import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderService } from '../server/providers/store.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import JSZip from 'jszip';
import { gzipSync } from 'node:zlib';
import { it, beforeEach, type TestContext } from 'node:test';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { mp4, setCompleteResponse, workflow, type Candidate } from './helpers/comfy-output.ts';

beforeEach(t => { if ('mock' in t) isolateLocalWorkflows(t); });

async function checkVideoSidecars(t: TestContext, engine: string, extras: Candidate[]) {
  const last = Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000866726565', 'hex')]);
  const opts = await workflow(t, [['first.mp4', VALID_MP4_BUFFER], ...extras, ['last.mp4', last]]);
  const run = () => generateLocalVideo({ ...opts, notes: 'engine=' + engine });
  for (const status of [200, 206]) {
    setCompleteResponse(extras, status);
    assert.deepEqual((await run()).outputs.map(output => output.buffer), [VALID_MP4_BUFFER, last]);
  }
  return { run, last };
}

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' accepts soundtracks with embedded cover art between two clips', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const dir = await mkdtemp(join(tmpdir(), 'comfy-cover-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cover = join(dir, 'cover.png');
    await writeFile(cover, makeValidPng(0, 0, 255, 32, 32));
    const extras: Candidate[] = [];
    for (const [ext, codec, type] of [
      ['mka', 'flac', 'audio/x-matroska'], ['flac', 'flac', 'audio/flac'],
      ['mp3', 'libmp3lame', 'audio/mpeg'], ['m4a', 'aac', 'audio/mp4'],
    ]) {
      const file = join(dir, 'sound.' + ext);
      const art = ext === 'mka' ? ['-attach', cover, '-metadata:s:t', 'mimetype=image/png']
        : ['-i', cover, '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v', 'attached_pic'];
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=0.5',
        ...art, '-c:a', codec, file]);
      extras.push(['track-' + ext, await readFile(file), type, 200, 'output']);
    }
    await checkVideoSidecars(t, engine, extras);
  });

  it(engine + ' distinguishes soundtracks and cover art from clips even with video headers', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const dir = await mkdtemp(join(tmpdir(), 'comfy-tracks-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cover = join(dir, 'cover.png');
    await writeFile(cover, makeValidPng(0, 0, 255, 32, 32));
    for (const [ext, audio, video, mime] of [
      ['mp4', 'aac', 'mpeg4', 'video/mp4'], ['webm', 'libvorbis', 'libvpx', 'video/webm'],
      ['mkv', 'pcm_s16le', 'mpeg4', 'video/x-matroska'], ['avi', 'pcm_s16le', 'mpeg4', 'video/x-msvideo'],
    ]) {
      const encode = async (name: string, args: string[]) => {
        const file = join(dir, name + '.' + ext);
        execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=0.25',
          ...args, '-c:a', audio, file]);
        return readFile(file);
      };
      const track = await encode('track', []);
      const movie = await encode('movie', ['-f', 'lavfi', '-i', 'color=blue:s=64x64:r=8:d=0.25',
        '-map', '0:a', '-map', '1:v', '-c:v', video]);
      const extras: Candidate[] = [['sound', track], ['second.' + ext, track, 'application/octet-stream']];
      if (ext === 'mp4') {
        extras.push(['cover', await encode('art', ['-i', cover, '-map', '0:a', '-map', '1:v',
          '-c:v', 'copy', '-disposition:v', 'attached_pic']), 'application/x-download']);
      }
      const { run, last } = await checkVideoSidecars(t, engine, extras);
      for (const item of extras) item[2] = mime;
      const opts = await workflow(t, extras);
      await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual((await run()).outputs.map(o => o.buffer), [VALID_MP4_BUFFER, last]);
      extras[0][1] = movie;
      for (const status of [200, 206]) {
        setCompleteResponse(extras, status);
        assert.deepEqual((await run()).outputs.map(o => o.buffer), [VALID_MP4_BUFFER, movie, last]);
      }
    }
  });

  it(engine + ' skips matching documents but preserves failed and incomplete video slots', async t => {
    const json = Buffer.from('{"seed":42}');
    const extras: Candidate[] = [
      ['metadata', json, 'application/json; charset=utf-8', 200, 'output'],
      ['workflow.metadata', json, 'application/json', 200, 'output'],
      ['binary', json, 'application/octet-stream', 200, 'output'],
      ['download', json, 'application/download', 200, 'output'],
      ['untyped', json, undefined, 200, 'output'],
      ['settings-code', Buffer.from('{"code":404,"seed":42}'), 'application/json'],
      ['settings-ok', Buffer.from('{"ok":true,"status":"success","detail":[{"shot":1}]}'), 'application/json'],
      ['resolution', Buffer.from('1920x1080'), 'text/plain'],
      ['positive_prompt', Buffer.from('{red|blue} boat'), 'application/octet-stream'],
      ['vtt', Buffer.from('WEBVTT\r\n\r\n00:00.000 --> 00:01.000\r\nHello\r\n\r\n00:01.000 --> 00:02.000\r\nWorld')],
      ['caption', Buffer.from('"Error 404 on a neon sign"'), 'application/json', 200, 'output'],
      ['anchored', Buffer.from('camera: &camera\n  fps: 24\nfirst: *camera'), 'application/yaml', 200, 'output'],
      ['title', Buffer.from('Error 404 - neon sign'), 'text/plain', 200, 'output'],
      ['scene-title', Buffer.from('Error loading screen in a retro game'), 'text/plain', 200, 'output'],
      ['job', Buffer.from('<job><status>200</status><code>0</code><width>500</width></job>'), undefined, 200, 'output', 'text/xml'],
      ['settings', Buffer.from('<?xml version="1.0"?><job><seed>42</seed></job>'), 'application/xml', 200, 'output'],
      ['prompt', Buffer.from('Locked camera overlooking a boat on a lake'), 'text/plain', 200, 'output'],
      ['dither', Buffer.from('Error diffusion dithering'), 'text/plain', 200, 'output'],
      ['neon', Buffer.from('Error 404 on a neon sign'), 'text/plain', 200, 'output'],
      ['city', Buffer.from('Forbidden City at dusk'), 'text/plain', 200, 'output'],
      ['love', Buffer.from('Forbidden love'), 'text/plain', 200, 'output'],
      ['film', Buffer.from('400 ISO film photo'), 'text/plain', 200, 'output'],
      ['scene', Buffer.from('500 soldiers ride downhill'), 'text/plain', 200, 'output'],
      ['style', Buffer.from('<lora:film:0.75> A boat on a lake'), 'text/plain', 200, 'output'],
      ['camera', Buffer.from('[wide shot] A boat on a lake'), 'text/plain', 200, 'output'],
      ['choice', Buffer.from('{red|blue} boat on a lake'), 'text/plain', 200, 'output'],
      ['shots', Buffer.from('[{"shot":"wide"},{"shot":"close"}]'), 'text/plain', 200, 'output'],
      ['params', Buffer.from('seed: 42\nprompt: rain'), 'application/yaml', 200, 'output'],
      ['steps', Buffer.from('{"step":1}\n{"step":2}\n'), 'application/x-ndjson', 200, 'output'],
      ['log', Buffer.from('{"errors":[],"seed":42}'), 'application/json', 200, 'output'],
      ['info', Buffer.from('<!-- generated --><meta fps="24"/>'), 'text/xml', 200, 'output'],
      ['notes', Buffer.from('# Shots\n\nWater and sky'), 'text/markdown', 200, 'output'],
      ['timing', Buffer.from('clip,start\nA,0'), 'text/csv', 200, 'output'],
      ['subtitles', Buffer.from('1\r\n00:00:00,000 --> 00:00:01,000\r\nHello\r\n'), 'application/x-subrip', 200, 'output'],
      ['captions', Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n'), 'text/vtt', 200, 'output'],
    ];
    for (const header of [undefined, 'application/octet-stream', 'application/x-download']) {
      extras.push(
        ['yaml-' + header, Buffer.from('seed: 42'), header, 200, 'output', 'application/yaml'],
        ['xml-' + header, Buffer.from('<job><note><![CDATA[2 < 3]]></note><fps>24</fps></job>'), header, 200, 'output', 'text/xml'],
        ['steps-' + header, Buffer.from('{"step":1}\n{"step":2}'), header, 200, 'output', 'application/x-ndjson'],
      );
    }
    await checkVideoSidecars(t, engine, extras);
    for (const bad of [
      ['middle', Buffer.from('<job><status>500</status></job>'), 'application/octet-stream', 200, 'output', 'application/xml'],
      ['middle', Buffer.from('<job><code>404</code></job>'), undefined, 200, 'output', 'text/xml'],
      ['middle', Buffer.from('<job><statusCode>503</statusCode></job>'), 'text/xml'],
      ['middle', Buffer.from('<job><success>false</success></job>'), 'text/xml'],
      ['middle', Buffer.from('<job><status_code>failed</status_code></job>'), 'application/xml'],
      ['middle', Buffer.from('<job><message>Failed to load video</message></job>'), undefined, 200, 'output', 'text/xml'],
      ['middle', Buffer.from('seed: ['), undefined, 200, 'output', 'text/yaml'],
      ['middle', Buffer.from('<job><fps></job>'), 'application/octet-stream', 200, 'output', 'application/xml'],
      ['middle', Buffer.from('{"step":1}\n{"step":'), undefined, 200, 'output', 'application/x-ndjson'],
      ['middle', Buffer.from('{"step":1}\n{"message":"Failed to load video"}'), undefined, 200, 'output', 'application/ndjson'],
      ['middle', Buffer.from('message: Failed to load video'), undefined, 200, 'output', 'application/yaml'],
      ['video_codec', Buffer.from('h264'), undefined, 200, 'output', 'video/mp4'],
      ['model', Buffer.from('Error reading file rain.safetensors'), 'application/octet-stream'],
      ['checkpoint', Buffer.from('{"detail":"Video not found"}')],
      ['resolution', Buffer.from('4K'), 'video/mp4'],
      ['video_codec', Buffer.from('failed'), 'application/octet-stream'],
      ['size', Buffer.from('1280x720'), 'video/mp4'],
      ['take.mp4', json, 'application/json'],
      ['take.mp4', Buffer.from('123456789'), 'application/json'],
      ['take.mp4', Buffer.from('true'), 'application/json'],
      ['middle', Buffer.from('false'), 'video/mp4'],
      ['take.mp4', Buffer.from('null'), 'application/octet-stream'],
      ['middle', Buffer.from('false'), undefined, 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('{"success":false}'), 'application/json'],
      ['middle', Buffer.from('nul'), 'application/json'],
      ['middle', Buffer.from('""'), 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('416'), 'application/json'],
      ['duration_ms', Buffer.from('500.'), 'application/json'],
      ['prompt', Buffer.from('[{"error":"clip unavailable"')],
      ['prompt', Buffer.from('[{"error":"retry|failed"}')],
      ['resolution', Buffer.from('1920x1080'), 'application/json'],
      ['sampler', Buffer.from('euler'), 'application/json'],
      ['sampler', Buffer.from('DPM++ 2M Karras'), 'application/json'],
      ['fps', Buffer.from('24000/1001'), 'application/json'],
      ['fps', Buffer.from('24000/0'), 'application/octet-stream'],
      ['model', Buffer.from('flux1-dev.safetensors'), 'application/json'],
      ['checkpoint', Buffer.from('checkpoints/foo.safetensors'), 'video/mp4'],
      ['duration', Buffer.from('00:00:03.500'), 'application/json'],
      ['duration', Buffer.from('00:61:03.500'), 'application/octet-stream'],
      ['vae', Buffer.from('ENOENT: no such file or directory, open model.safetensors'), 'application/octet-stream'],
      ['duration', Buffer.from('3.5s'), undefined, 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('{"error":"retry|failed"} extra')],
      ['prompt', Buffer.from('{"Stay"|"Go"}'), 'application/json'],
      ['sampler', Buffer.from('Forbidden'), 'application/octet-stream'],
      ['aspect_ratio', Buffer.from('16:9'), undefined, 200, 'output', 'video/mp4'],
      ['resolution', Buffer.from('1920x1080'), 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('[{"status":"Not Found"}]'), 'application/octet-stream'],
      ['middle', Buffer.from('"Not Found".'), 'text/plain'],
      ['middle', Buffer.from('503 Service Unavailable!'), 'text/plain'],
      ['seed', Buffer.from('00042'), 'application/json'],
      ['frame_count', Buffer.from('0048'), 'text/plain', 200, 'output', 'video/mp4'],
      ['resolution', Buffer.from('1e999')],
      ['frame_count', Buffer.from('4e2'), undefined, 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('HTTP 404 Not Found'), 'application/octet-stream'],
      ['prompt', Buffer.from('"Error reading file"')],
      ['prompt', Buffer.from('["Error reading file"]'), 'text/plain'],
      ['prompt', Buffer.from('"Stay here," she says.'), undefined, 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('{"code":"404","message":"Clip unavailable"}')],
      ['prompt', Buffer.from('Wide shot'), undefined, 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n\n00:01.000 -->')],
      ['middle', Buffer.from('1\n00:00:00,000 --> 00:00:01,000')],
      ['middle', Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHi'), undefined, 200, 'output', 'video/mp4'],
      ['width', Buffer.from('HTTP 416'), 'text/plain'],
      ['resolution', Buffer.from('HTTP 400'), 'text/plain'],
      ['duration_ms', Buffer.from('{"status":500}'), 'application/json'],
      ['frame_count', Buffer.from('400'), 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['height', Buffer.from('{"status":400}'), 'application/json'],
      ['width', Buffer.from('416'), 'application/json', 200, 'output', 'video/mp4'],
      ['middle', Buffer.alloc(0), 'text/plain'],
      ['negative_prompt', Buffer.alloc(0), 'text/plain', 200, null, 'video/mp4'],
      ['negative_prompt', Buffer.from('\n'), 'application/octet-stream'],
      ['negative_prompt', Buffer.from('Error reading file'), 'text/plain'],
      ['middle', Buffer.from('404'), 'application/json'],
      ['middle', Buffer.from('500'), 'application/json'],
      ['middle', Buffer.from('{"status":512}'), 'application/json'],
      ['middle', Buffer.from('HTTP 512'), 'text/plain'],
      ['take.mp4', Buffer.from('512'), 'application/json'],
      ['middle', Buffer.from('503'), 'application/octet-stream'],
      ['middle', Buffer.from('"500"')],
      ['take.mp4', json, 'application/x-download'],
      ['middle', json, 'application/force-download', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('["","Error reading file"]'), 'application/json'],
      ['middle', Buffer.from('{"detail":"Not Found"}'), 'application/x-binary'],
      ['middle', Buffer.from('{"success":false}'), 'application/force-download'],
      ['middle', Buffer.from('render failed'), 'text/plain', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('Error'), 'text/plain'],
      ['middle', Buffer.from('Error: missing clip'), 'text/plain'],
      ['middle', Buffer.from('Error 404 Not Found'), 'text/plain'],
      ['middle', Buffer.from('Error loading video'), 'text/plain'],
      ['middle', Buffer.from('Error 404 - file missing'), 'text/plain'],
      ['middle', Buffer.from('Error reading file'), 'text/plain'],
      ['middle', Buffer.from('Error code: 404'), 'text/plain'],
      ['middle', Buffer.from('"Error reading file"'), 'application/json'],
      ['middle', Buffer.from('{"error":"missing clip"}'), 'application/octet-stream'],
      ['middle', Buffer.from('{"status":"failed"}'), 'application/download'],
      ['middle', Buffer.from('{"status":404,"message":"Not Found"}'), 'application/octet-stream'],
      ['middle', Buffer.from('{"message":"Error reading file"}'), 'application/download'],
      ['middle', Buffer.from('["Error code: 404"]'), 'application/json'],
      ['middle', Buffer.from('{"errors":["file missing"]}')],
      ['middle', Buffer.from('{"seed":'), 'application/download'],
      ['middle', Buffer.from('just text'), 'application/octet-stream'],
      ['middle', Buffer.from('shot: *absent'), 'application/yaml'],
      ['middle', Buffer.from('detail: &why missing\nerror: *why'), 'application/yaml'],
      ['middle', json, 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['middle', json, undefined, 206, 'output', undefined, { range: 'bytes 0-10/18' }],
      ['middle', Buffer.from('Error 404'), 'text/plain', 206, 'output', undefined, { range: 'bytes 0-8/9' }],
      ['middle', Buffer.from('Forbidden'), 'text/plain'],
      ['middle', Buffer.from('403 Forbidden: no access'), 'text/plain'],
      ['middle', Buffer.from('500'), 'text/plain'],
      ['middle', Buffer.from('HTTP/1.1 502 Bad Gateway'), 'text/plain'],
      ['middle', Buffer.from('Internal Server Error'), 'text/plain', 200, 'output'],
      ['middle', Buffer.from('Bad Gateway'), 'text/plain', 206, 'output', undefined, { range: 'bytes 0-10/11' }],
      ['middle', Buffer.from('gateway timeout: upstream unavailable'), 'text/plain; charset=utf-8'],
      ['middle', Buffer.from('{"error":"missing clip"}'), 'application/json'],
      ['middle', Buffer.from('{"seed":'), 'application/json'],
      ['middle', Buffer.from('<html>not found</html>'), 'application/xml'],
      ['middle', Buffer.from('not found'), 'text/vtt'],
      ['middle', Buffer.from('{"errors":["render failed"]}'), 'application/json'],
      ['middle', Buffer.from('{"error":"missing clip"}'), 'text/plain'],
      ['middle', Buffer.from('[{"error":"missing clip"}]'), 'text/plain'],
      ['middle', Buffer.from('{"step":1}\n{"error":"failed"}'), 'application/x-ndjson'],
      ['middle', Buffer.from('{"step":1}\n{"step":'), 'application/x-ndjson'],
      ['middle', Buffer.from('error: missing clip'), 'application/yaml'],
      ['middle', Buffer.from('{red|blue} boat'), 'text/plain', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('seed: 42'), 'application/yaml', 206, 'output', undefined, { range: 'bytes 0-7/16' }],
      ['middle', Buffer.from('<html>Bad Gateway</html>'), 'text/plain'],
      ['middle', Buffer.from('render failed'), 'application/x-subrip'],
      ['middle', Buffer.from('[wide shot] A boat'), 'text/plain', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from([0xff, 0, 1]), 'text/plain'],
      ['middle', VALID_MP4_BUFFER.subarray(0, 32), 'text/plain', 206, 'output', undefined,
        { range: 'bytes 0-31/' + VALID_MP4_BUFFER.length }],
      ['middle', json, 'application/json', 206, 'output', undefined, { range: 'bytes 0-10/30' }],
    ] satisfies Candidate[]) {
      const opts = await workflow(t, [['first.mp4', mp4, 'video/mp4'], bad, ['last.mp4', mp4, 'video/mp4']]);
      await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }),
        { code: 'LOCAL_OUTPUT_INVALID' }, bad[0] + ' ' + bad[2]);
    }
    const failed = await workflow(t, [['first.mp4', mp4], ['middle', Buffer.from('512'), 'application/json', 500], ['last.mp4', mp4]]);
    await assert.rejects(generateLocalVideo({ ...failed, notes: 'engine=' + engine }), /HTTP 500/);
    for (const first of [
      ['first.mp4', Buffer.from('null')],
      ['unknown', Buffer.from('416'), 'application/json'],
      ['width', Buffer.from('HTTP 416'), 'text/plain', 200, null],
      ['negative_prompt', Buffer.from('Error reading file'), 'text/plain'],
    ] satisfies Candidate[]) {
      const opts = await workflow(t, [first, ['last.mp4', mp4]]);
      await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }), { code: 'LOCAL_OUTPUT_INVALID' });
    }
    // A misleading text label cannot turn a real MP4 into a prompt.
    const opts = await workflow(t, [['first.mp4', mp4], ['middle', VALID_MP4_BUFFER, 'text/plain'], ['last.mp4', mp4]]);
    const result = await generateLocalVideo({ ...opts, notes: 'engine=' + engine });
    assert.deepEqual(result.outputs.map(output => output.buffer), [mp4, VALID_MP4_BUFFER, mp4]);
  });

  it(engine + ' identifies extensionless audio by its streams without dropping an audio-first movie', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const dir = await mkdtemp(join(tmpdir(), 'comfy-sound-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const audio = ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=0.5'];
    const extras: Candidate[] = [];
    for (const [ext, codec, type] of [
      ['wav', 'pcm_s16le', 'audio/wav'], ['mp3', 'libmp3lame', 'audio/mpeg'],
      ['flac', 'flac', 'audio/flac'], ['aac', 'aac', 'audio/aac'],
      ['caf', 'pcm_s16le', 'audio/x-caf'], ['ac3', 'ac3', 'audio/ac3'],
      ['mka', 'flac', 'audio/x-matroska'],
    ]) {
      const file = join(dir, 'sound.' + ext);
      execFileSync(ffmpeg, ['-v', 'error', ...audio, '-c:a', codec, file]);
      extras.push(['sound-' + extras.length, await readFile(file), type, 200, 'output']);
    }
    const mixed = extras[extras.length - 1];
    // An empty tar consists of two zero-filled end blocks.
    extras.push(['bundle', Buffer.alloc(1024), 'application/x-tar', 200, 'output']);
    await checkVideoSidecars(t, engine, extras);
    const { run, last } = await checkVideoSidecars(t, engine, [mixed]);
    mixed[1] = execFileSync(ffmpeg, ['-v', 'error', ...audio, '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=10:d=0.5',
      '-map', '0:a', '-map', '1:v', '-c:a', 'flac', '-c:v', 'libvpx', '-f', 'matroska', 'pipe:1']);
    const movie = mixed[1];
    mixed[1] = movie.subarray(0, 32);
    mixed[6] = { range: 'bytes 0-31/' + movie.length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    mixed[1] = movie;
    mixed[3] = 200;
    mixed[6] = undefined;
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    mixed[2] = 'video/x-matroska';
    assert.deepEqual((await run()).outputs.map(output => output.buffer), [VALID_MP4_BUFFER, mixed[1], last]);
  });

  it(engine + ' saves clips around complete audio and archives without dropping a video slot', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const ogg = (extra: string[]) => execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
      'anullsrc=r=48000:cl=stereo:d=0.5', ...extra, '-c:a', 'libvorbis', '-f', 'ogg', 'pipe:1']);
    const audio = ogg([]);
    const movie = ogg(['-f', 'lavfi', '-i', 'color=blue:s=64x64:r=10:d=0.5', '-map', '0:a', '-map', '1:v', '-c:v', 'libvpx']);
    assert.equal(movie.toString('latin1', 27 + movie[26], 34 + movie[26]), '\x01vorbis');
    const zip = await new JSZip().file('notes.txt', 'take 1').generateAsync({ type: 'nodebuffer' });
    const sound: Candidate = ['sound.ogg', audio, 'audio/ogg', 200, 'output'];
    const archive: Candidate = ['notes.zip', zip, 'application/zip', 200, 'output'];
    // AIFF needs a seekable output to finalize its FORM size.
    const dir = await mkdtemp(join(tmpdir(), 'comfy-sidecar-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const encode = async (name: string, codec: string) => {
      const file = join(dir, name);
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=0.25', '-c:a', codec, file]);
      return readFile(file);
    };
    const wma: Candidate = ['voice.wma', await encode('voice.wma', 'wmav2'), 'audio/x-ms-wma', 200, 'output'];
    const extras: Candidate[] = [
      sound, archive, wma,
      ['take.aiff', await encode('take.aiff', 'pcm_s16be'), 'audio/aiff', 200, 'output'],
      ['extras.tar.gz', gzipSync(Buffer.alloc(1024)), 'application/gzip', 200, 'output'],
    ];
    const { run, last } = await checkVideoSidecars(t, engine, extras);
    const original = wma[1];
    wma[1] = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=10:d=0.5',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=0.5', '-map', '1:a', '-map', '0:v',
      '-c:a', 'wmav2', '-c:v', 'wmv2', '-f', 'asf', 'pipe:1']);
    wma[3] = 200;
    wma[6] = undefined;
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    wma[1] = original;
    sound[1] = movie.subarray(0, 32);
    sound[6] = { range: 'bytes 0-31/' + movie.length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    // Even with a matching transfer length, the audio stream alone cannot prove completeness.
    sound[1] = movie.subarray(0, movie.lastIndexOf('OggS'));
    sound[6] = { range: 'bytes 0-' + (sound[1].length - 1) + '/' + sound[1].length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    sound[1] = movie;
    sound[6] = { range: 'bytes 0-' + (movie.length - 1) + '/' + movie.length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    sound[2] = 'video/ogg';
    assert.deepEqual((await run()).outputs.map(output => output.buffer), [VALID_MP4_BUFFER, movie, last]);
  });

  it(engine + ' saves clips in order with JSON metadata between them', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-metadata-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const first = VALID_MP4_BUFFER;
    const last = Buffer.concat([first, Buffer.from('0000000866726565', 'hex')]);
    const types = [
      'application/octet-stream', 'application/x-octet-stream', 'binary/octet-stream', 'application/binary',
      'application/x-binary', 'application/download', 'application/x-download', 'application/force-download',
    ];
    const metadata: Candidate[] = types.map((type, i) =>
      ['seed-' + i + ['', '.metadata', '.bin'][i % 3], Buffer.from('{"seed":42}'), type]);
    metadata.push(['prompts', Buffer.from('["day",""]'), 'application/json']);
    for (const [i, type] of ['application/json', 'application/octet-stream', undefined].entries()) {
      for (const [j, value] of [123456789, '', true, false, null, 480, 512, 540, 576, '512'].entries()) {
        metadata.push(['setting-' + i + '-' + j, Buffer.from(JSON.stringify(value)), type]);
      }
    }
    metadata.push(['night', Buffer.from('File not found on a neon sign'), 'text/plain'],
      ['title', Buffer.from('{"detail":"Permission denied by the king"}'), 'application/json'],
      ['story', Buffer.from('Failed to fetch water before sunset'), 'text/plain']);
    const { baseUrl } = await workflow(t, [['first.mp4', first], ...metadata, ['last.mp4', last]]);
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      baseUrl, notes: 'engine=' + engine });
    for (const status of [200, 206]) {
      setCompleteResponse(metadata, status);
      const saveToPath = join(dir, status + '.mp4');
      await service.generateVideo({ providerId, model: 'local-h3', prompt: 'rain', saveToPath });
      assert.deepEqual(await readFile(saveToPath), first);
      assert.deepEqual(await readFile(join(dir, status + '-2.mp4')), last);
    }
  });

  it(engine + ' keeps clips in order around named dimensions and blank prompts', async t => {
    const first: Candidate = ['first.mp4', mp4, 'video/mp4'];
    const last: Candidate = ['last.mp4', VALID_MP4_BUFFER, 'video/mp4'];
    for (const setting of [
      ['width', Buffer.from('416'), 'application/json'],
      ['height', Buffer.from('"400"'), 'application/octet-stream'],
      ['frame_width', Buffer.from('400')],
      ['seed', Buffer.from('500'), 'text/plain'],
      ['resolution', Buffer.from('"416"'), 'application/json'],
      ['duration_ms', Buffer.from('500'), 'text/plain'],
      ['frame_count', Buffer.from('400'), 'application/octet-stream'],
      ['duration_ms', Buffer.from('500.0'), 'application/json'],
      ['resolution', Buffer.from('416.0')],
      ['frame_count', Buffer.from('4e2'), 'application/octet-stream'],
      ['prompt', Buffer.from('Locked camera overlooking a lake')],
      ['prompt', Buffer.from('"Stay here," she says, watching the train.')],
      ['positive_prompt', Buffer.from('["street":"station":0.6] at dusk'), 'application/octet-stream'],
      ['prompt', Buffer.from('[{storm|rain}:clear:0.3]')],
      ['prompt', Buffer.from('[{rain|{fog|snow}}:clear:0.3]')],
      ['negative_prompt', Buffer.from('[{|rain}:sun:0.3]'), 'application/octet-stream'],
      ['resolution', Buffer.from('1920x1080')],
      ['aspect_ratio', Buffer.from('16:9'), 'application/octet-stream'],
      ['sampler', Buffer.from('euler'), 'application/x-download'],
      ['sampler_name', Buffer.from('DPM++ 2M Karras'), 'application/octet-stream'],
      ['fps', Buffer.from('24000/1001')],
      ['frame_rate', Buffer.from('23.976 fps'), 'application/x-download'],
      ['duration', Buffer.from('3.5s')],
      ['duration', Buffer.from('00:00:03.500'), 'application/octet-stream'],
      ['model', Buffer.from('flux1-dev.safetensors')],
      ['checkpoint', Buffer.from('checkpoints/foo.safetensors'), 'application/octet-stream'],
      ['ckpt_name', Buffer.from('SDXL\\Model (1).ckpt'), 'application/x-download'],
      ['vae', Buffer.from('vae/model.safetensors')],
      ['unet_name', Buffer.from('diffusion_models/core.gguf')],
      ['clip_name', Buffer.from('clip_l.safetensors'), 'application/octet-stream'],
      ['lora_name', Buffer.from('style.safetensors'), 'application/x-download'],
      ['resolution', Buffer.from('1080p')],
      ['resolution', Buffer.from('4K'), 'application/octet-stream'],
      ['model', Buffer.from('[v2] rain.safetensors')],
      ['ckpt_name', Buffer.from('sdxl.safetensors [31aa22bc4d]'), 'application/x-download'],
      ['checkpoint', Buffer.from('C:\\Models\\rain.safetensors')],
      ['size', Buffer.from('1280x720'), 'application/octet-stream'],
      ['video_codec', Buffer.from('h264'), 'application/x-download'],
      ['prompt', Buffer.from('{"Stay here"|"Come back"}')],
      ['negative_prompt', Buffer.from('[{"No"|"Never"}:rain:0.5]'), 'application/octet-stream'],
      ['positive_prompt', Buffer.from('[{rain|"Run"}:sun:0.5]'), 'text/plain'],
      ['seed', Buffer.from('00042'), 'application/octet-stream'],
      ['negative_prompt', Buffer.from('[{fog|haze}:clear:0.5]'), 'application/octet-stream'],
      ['seed', Buffer.from('00042'), 'text/plain'],
      ['frame_count', Buffer.from('0048'), 'text/plain'],
      ['negative_prompt', Buffer.from('blur, camera shake'), 'application/octet-stream'],
      ['captions', Buffer.from('WEBVTT\n\nshot 1\n00:00.000 --> 00:01.000 align:start\nHi\n')],
      ['subtitles', Buffer.from('1\r\n00:00:00,000 --> 00:00:01,000\r\nHi\r\n'), 'application/octet-stream'],
      ['prompt', Buffer.alloc(0), undefined, 200, 'output', 'text/plain'],
      ['negative_prompt', Buffer.alloc(0), 'text/plain'],
      ['negative-prompt.txt', Buffer.from(' \r\n'), 'text/plain; charset=utf-8'],
    ] satisfies Candidate[]) {
      for (const position of [0, 1, 2]) {
        const files = [first, last];
        files.splice(position, 0, setting);
        const opts = await workflow(t, files);
        const result = await generateLocalVideo({ ...opts, notes: 'engine=' + engine });
        assert.deepEqual(result.outputs.map(o => o.buffer), [mp4, VALID_MP4_BUFFER]);
      }
    }
  });

  it(engine + ' skips expired sidecars unless the server identifies a video', async t => {
    const empty = Buffer.alloc(0);
    const run = async (...extras: Candidate[]) => {
      const opts = await workflow(t, [['first.mp4', mp4], ...extras, ['last.mp4', VALID_MP4_BUFFER]]);
      return generateLocalVideo({ ...opts, notes: 'engine=' + engine });
    };
    for (const status of [404, 410]) {
      const result = await run(['notes.zip', empty, undefined, status], ['notes.tar.gz', empty, 'application/gzip', status],
        ['notes.yaml', empty, undefined, status, 'output', 'application/yaml'],
        ['notes.yml', empty, undefined, status, 'output', 'text/yaml'],
        ['notes.xml', empty, undefined, status, 'output', 'application/xml'],
        ['notes.jsonl', empty, undefined, status, 'output', 'application/x-ndjson']);
      assert.deepEqual(result.outputs.map(o => o.buffer), [mp4, VALID_MP4_BUFFER]);
    }
    await assert.rejects(run(['notes.zip', empty, 'video/mp4', 404]), /HTTP 404/);
    await assert.rejects(run(['notes.tar.gz', empty, 'application/gzip', 404, 'output', 'video/mp4']), /HTTP 404/);
    await assert.rejects(run(['notes.yml', empty, 'video/mp4', 410, 'output', 'text/yaml']), /HTTP 410/);
    await assert.rejects(run(['notes.xml', empty, undefined, 404, 'output', 'video/mp4']), /HTTP 404/);
    await assert.rejects(run(['notes.yaml', empty, undefined, 500, 'output', 'application/yaml']), /HTTP 500/);
  });

  it(engine + ' keeps the original takes when an unlabelled download returns an HTTP error', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-http-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['take.mp4', 'take-2.mp4', 'take-3.mp4'].map(name => join(dir, name));
    const clips = paths.map((_, i) => Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, i])]));
    const originals = paths.map((_, i) => Buffer.from('original ' + i));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    const middle: Candidate = ['middle', clips[1]];
    const { baseUrl } = await workflow(t, [
      ['first.mp4', clips[0], 'video/mp4'], middle, ['last.mp4', clips[2], 'video/mp4'],
    ]);
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      baseUrl, notes: 'engine=' + engine });
    const run = () => service.generateVideo({ providerId, model: 'local-h3', prompt: 'rain', saveToPath: paths[0] });
    for (const status of [200, 206]) {
      const respond = (body: Buffer) => {
        middle[1] = body;
        setCompleteResponse([middle], status);
      };
      await Promise.all(paths.map((path, i) => writeFile(path, originals[i])));
      const failures = ['File not found', 'Permission denied', 'Failed to fetch',
        'Traceback (most recent call last):\n  File "worker.py"\nValueError: missing clip',
        'upstream connect error or disconnect/reset before headers. reset reason: connection failure',
        'Video not found', 'No healthy upstream', '\x1b[31mError reading file\x1b[0m',
        'The requested URL was not found on this server.', 'Missing URL', 'Failed to load video',
        'The requested URL was not found on the server. Check the address and try again.',
        '404 page not found', '503 Service Temporarily Unavailable', 'No such file or directory',
        "[Errno 2] No such file or directory: 'clip.mp4'", "ENOENT: no such file or directory, open 'clip.mp4'"];
      middle[2] = 'text/plain';
      for (const message of [
        ...failures,
        '404 Not Found - file missing', '403 Forbidden (expired)', 'HTTP 404 Not Found', 'Error reading file', 'Error code: 404',
        '["HTTP/1.1 404 Not Found"]', '["Error reading file"]', '502 Bad Gateway.\nproxy trace',
        '"Not Found"\r\nrequest details',
      ]) {
        respond(Buffer.from(message));
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' }, message);
        assert.deepEqual(await read(), originals);
      }
      middle[2] = 'application/json';
      for (const message of [
        '{"detail":"Not Found"}', '{"success":false}', '{"ok":false}', '{"status":"failure"}', '{"status":"fail"}',
        '{"detail":[{"loc":["body","filename"],"msg":"Field required","type":"missing"}]}',
        '{"statusCode":404,"message":"Clip unavailable"}', '{"code":500,"message":"Clip unavailable"}',
        '{"status_code":"403","message":"Clip unavailable"}',
        '{"status":"404 Not Found","message":"Clip unavailable"}',
        '{"statusCode":"HTTP 502 Bad Gateway"}', '{"status_code":"HTTP/1.1 401 Unauthorized"}',
        '{"code":"503 Service Unavailable","message":"Clip unavailable"}',
        '{"message":"HTTP/1.1 404 Not Found"}', '{"detail":"HTTP/2 503 Service Unavailable"}',
        JSON.stringify({ message: '502 Bad Gateway.\nproxy trace' }),
        JSON.stringify({ detail: '"Not Found"\r\nrequest details' }),
        '{"status":"Not Found"}', '{"statusCode":"Forbidden!"}', '{"code":"Bad Gateway.","message":"Clip unavailable"}',
        ...failures.flatMap(text => [JSON.stringify({ detail: text }), JSON.stringify({ message: text })]),
      ]) {
        respond(Buffer.from(message));
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' }, message);
        assert.deepEqual(await read(), originals);
      }
      respond(clips[1]);
      await run();
      assert.deepEqual(await read(), clips);
    }
  });

  it(engine + ' keeps all three images when a middle download with a sidecar name disconnects', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-interrupted-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['frame.png', 'frame-2.png', 'frame-3.png'].map(name => join(dir, name));
    const previous = paths.map((_, i) => makeValidPng(i, 0, 0));
    const frames = paths.map((_, i) => makeValidPng(i + 3, 0, 0, 64, 64));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    const providerId = 'local-minimax-h3';
    const service = new ProviderService(join(dir, 'config.json'));
    for (const ext of ['latent', 'npz', 'npy', 'ass', 'ssa', 'safetensors']) {
      const middle: Candidate = ['middle.' + ext, frames[1], 'application/octet-stream', 200, 'output'];
      const { baseUrl } = await workflow(t, [['a.png', frames[0]], middle, ['c.png', frames[2]]]);
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const run = () => service.generateImage({ providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath: paths[0] });
      for (const status of [200, 206]) {
        await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
        const size = frames[1].length;
        middle[3] = status;
        middle[6] = { range: status === 206 ? 'bytes 0-' + (size - 1) + '/' + size : undefined, cutAt: 64 };
        await assert.rejects(run());
        assert.deepEqual(await read(), previous);
        middle[6].cutAt = undefined;
        await run();
        assert.deepEqual(await read(), frames);
      }
    }
  });

  for (const [image, stale] of [[true, '1.mp4'], [false, '1.png'], [false, '1.json'], [false, '1.npz']] as const) {
    const ext = image ? '.png' : '.mp4';
    it(engine + ' preserves the middle ' + ext + ' slot when the filename is ' + stale, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'comfy-label-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const paths = ['take', 'take-2', 'take-3'].map(name => join(dir, name + ext));
      const media = (id: number) => image ? makeValidPng(id, 0, 0)
        : Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, id])]);
      const previous = paths.map((_, i) => media(i));
      const incoming = paths.map((_, i) => media(i + 3));
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const files: Candidate[] = incoming.map((body, i) => [i + ext, body, image ? undefined : 'video/mp4']);
      const middle = files[1];
      middle[0] = stale;
      const { baseUrl } = await workflow(t, files);
      const service = new ProviderService(join(dir, 'config.json'));
      const providerId = 'local-minimax-h3';
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const opts = { providerId, requiredProviderId: providerId, prompt: 'blue', saveToPath: paths[0] };
      const run = () => image ? service.generateImage({ ...opts, model: 'local/minimax-h3-image' })
        : service.generateVideo({ ...opts, model: 'local-h3' });
      const size = incoming[1].length;
      const range = 'bytes 0-' + (size - 1) + '/' + size;
      for (const header of [undefined, 'application/octet-stream', 'image/png', 'video/mp4']) {
        middle[2] = header;
        await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
        middle[3] = 206;
        for (const end of [1, 4, 8, 11, 32]) {
          middle[1] = incoming[1].subarray(0, end);
          middle[6] = { range: 'bytes 0-' + (end - 1) + '/' + size };
          await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
        }
        middle[1] = incoming[1];
        for (const status of [200, 206]) {
          await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
          middle[3] = status;
          middle[6] = { range: status === 206 ? range : undefined };
          for (const cutAt of [0, 1, 4, 8, 11, 64]) {
            middle[6].cutAt = cutAt;
            await assert.rejects(run());
            assert.deepEqual(await read(), previous);
          }
          middle[6].cutAt = undefined;
          await run();
          assert.deepEqual(await read(), incoming);
        }
      }
    });
  }

  it(engine + ' saves clips around tensor and checkpoint sidecars without dropping a failed slot', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-tensor-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['take.mp4', 'take-2.mp4', 'take-3.mp4'].map(name => join(dir, name));
    const clips = paths.map((_, i) => Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, i])]));
    const originals = paths.map((_, i) => Buffer.from('original ' + i));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    // A protocol 4 pickle, and a zip archive as written by torch.save.
    const pickle = Buffer.from('gASVMAAAAAAAAAB9lCiMBnRlbnNvcpSMCF9fbWFpbl9flIwGVGVuc29ylJOUKVKUjARzdGVwlEsDdS4=', 'base64');
    const torchZip = Buffer.from('UEsDBBQAAAAAADBonF2Afzm3OQAAADkAAAAQAAAAYXJjaGl2ZS9kYXRhLnBrbIACfXEAKFgGAAAAdGVuc29ycQFjX19tYWluX18KVGVuc29yCnECKVJxA1gEAAAAc3RlcHEESwN1LlBLAwQUAAAAAAAwaJxdhT3jGQYAAAAGAAAAEQAAAGFyY2hpdmUvYnl0ZW9yZGVybGl0dGxlUEsDBBQAAAAAADBonF2bjtJtAQAAAAEAAAAPAAAAYXJjaGl2ZS92ZXJzaW9uM1BLAQIUAxQAAAAAADBonF2Afzm3OQAAADkAAAAQAAAAAAAAAAAAAACAAQAAAABhcmNoaXZlL2RhdGEucGtsUEsBAhQDFAAAAAAAMGicXYU94xkGAAAABgAAABEAAAAAAAAAAAAAAIABZwAAAGFyY2hpdmUvYnl0ZW9yZGVyUEsBAhQDFAAAAAAAMGicXZuO0m0BAAAAAQAAAA8AAAAAAAAAAAAAAIABnAAAAGFyY2hpdmUvdmVyc2lvblBLBQYAAAAAAwADALoAAADKAAAAAAA=', 'base64');
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    for (const ext of ['pt', 'pth', 'ckpt', 'pkl']) {
      for (const sidecar of [pickle, torchZip]) {
        const middle: Candidate = ['weights.' + ext, sidecar, 'application/octet-stream', 200, 'output'];
        const { baseUrl } = await workflow(t, [['a.mp4', clips[0], 'video/mp4'], middle, ['c.mp4', clips[2], 'video/mp4']]);
        await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
          baseUrl, notes: 'engine=' + engine });
        const run = () => service.generateVideo({ providerId, model: 'local-h3', prompt: 'rain', saveToPath: paths[0] });
        for (const status of [200, 206]) {
          await Promise.all(paths.map((path, i) => writeFile(path, originals[i])));
          setCompleteResponse([middle], status);
          await run();
          assert.deepEqual((await read()).slice(0, 2), [clips[0], clips[2]]);
        }
        // An incomplete transfer of the sidecar still blocks the batch.
        await Promise.all(paths.map((path, i) => writeFile(path, originals[i])));
        middle[3] = 200;
        middle[6] = { cutAt: 8 };
        await assert.rejects(run());
        assert.deepEqual(await read(), originals);
        middle[6] = undefined;
      }
      // A clip saved under a tensor name is still a clip.
      {
        const middle: Candidate = ['middle.' + ext, clips[1], 'application/octet-stream', 200, 'output'];
        const { baseUrl } = await workflow(t, [['a.mp4', clips[0], 'video/mp4'], middle, ['c.mp4', clips[2], 'video/mp4']]);
        await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
          baseUrl, notes: 'engine=' + engine });
        await Promise.all(paths.map((path, i) => writeFile(path, originals[i])));
        await service.generateVideo({ providerId, model: 'local-h3', prompt: 'rain', saveToPath: paths[0] });
        assert.deepEqual(await read(), clips);
      }
      // An error body or a failed download under a tensor name keeps the saved takes.
      for (const failure of ['text', 'json', 'declared-404'] as const) {
        const middle: Candidate = ['middle.' + ext, Buffer.from('Video not found'), 'text/plain', 200, 'output'];
        if (failure === 'json') {
          middle[1] = Buffer.from('{"detail":"Not Found"}');
          middle[2] = 'application/json';
        }
        if (failure === 'declared-404') {
          middle[1] = Buffer.alloc(0);
          middle[2] = undefined;
          middle[3] = 404;
          middle[5] = 'video/mp4';
        }
        const { baseUrl } = await workflow(t, [['a.mp4', clips[0], 'video/mp4'], middle, ['c.mp4', clips[2], 'video/mp4']]);
        await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
          baseUrl, notes: 'engine=' + engine });
        await Promise.all(paths.map((path, i) => writeFile(path, originals[i])));
        await assert.rejects(service.generateVideo({ providerId, model: 'local-h3', prompt: 'rain', saveToPath: paths[0] }));
        assert.deepEqual(await read(), originals, ext + ' ' + failure);
      }
    }
  });
}
