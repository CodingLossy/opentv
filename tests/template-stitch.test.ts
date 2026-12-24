import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { VALID_MP4_BUFFER, VALID_WAV_BUFFER } from './fixtures/media.ts';
import { mimeTypeFromFilename } from '../server/projects/store.ts';
import { formatUserError, registerTemplateMediaMessage } from '../web/src/utils/errorDisplay.ts';
import { templateMediaMessage } from '../web/src/i18n/template-media.ts';
import { buildInitialTimelineFromCanvas } from '../web/src/components/workbenches/videoeditor/timelineUtils.ts';
import type { AssetRef, CanvasNode } from '../shared/types.ts';

const cdn = 'https://libtv-res.liblib.art';
function remote(kind: 'audio' | 'video', name: string): AssetRef {
  return { id: name, name, kind, relativePath: 'remote/' + name, url: cdn + '/' + name, createdAt: '' };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-template-stitch-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), enableWatcher: false,
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const { project, canvas } = await server.store.createProject({ name: 'Template stitch' });
  const base = '/api/projects/' + project.id + '/canvases/' + canvas.id;
  const editor: CanvasNode = {
    id: 'ed', type: 'editor', position: { x: 400, y: 0 },
    data: { nodeType: 'editor', label: 'Editor', status: 'idle', width: 160, height: 90 },
  };
  async function connect(...assets: AssetRef[]) {
    const nodes = assets.map((asset, i): CanvasNode => {
      const type = asset.kind === 'video' ? 'video' : 'audio';
      return { id: 'n' + i, type, position: { x: 0, y: 100 * i },
        data: { nodeType: type, label: asset.name, status: 'completed', outputAssets: [asset] } };
    });
    return server.store.updateCanvas(project.id, canvas.id, {
      nodes: [...nodes, editor], edges: nodes.map(n => ({ id: 'e' + n.id, source: n.id, target: editor.id })),
    });
  }
  async function health() {
    const response = await server.app.request(base + '/media-health');
    assert.equal(response.status, 200);
    return (await response.json() as { mediaHealth: Record<string, unknown> }).mediaHealth;
  }
  const stitch = () => server.app.request(base + '/stitch?wait=1', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: editor.id }),
  });
  const calls: string[] = [];
  let reply = (url: string) => new Response(new Uint8Array(url.endsWith('.wav') ? VALID_WAV_BUFFER : VALID_MP4_BUFFER));
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    calls.push(String(input));
    assert.equal(init?.redirect, 'error');
    assert.ok(init.signal);
    return reply(String(input));
  });
  const post = (route: string, body: unknown, signal?: AbortSignal) => server.app.request(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  return { root, project, server, post, connect, health, stitch, calls, respond: (fn: typeof reply) => { reply = fn; } };
}

test('editor preview, timeline export and Quick Stitch reuse verified template files', async t => {
  const { project, server, post, connect, stitch, calls } = await fixture(t);
  const video = { ...remote('video', 'v.mp4'), url: 'https://files.tapnow.media/v.mp4' };
  const audio = remote('audio', 'voice.wav');
  const canvas = await connect(video, audio);
  const timeline = buildInitialTimelineFromCanvas('ed', canvas, project.id);
  assert.deepEqual(timeline.clips.map(clip => clip.thumbnailUrl), [video.url, audio.url]);
  const clips = timeline.clips.map(clip => ({ ...clip, durationSec: 1, trimEndSec: 1, volume: 2 }));
  for (const clip of clips) {
    const response = await post('/template-media', clip);
    assert.equal(response.status, 200);
    const { relativePath } = await response.json() as { relativePath: string };
    assert.match(relativePath, /^assets\/\.template-media\/[a-f0-9]{64}\.(mp4|wav)$/);
    const media = await server.app.request('/api/projects/' + project.id + '/assets/file?path=' + encodeURIComponent(relativePath),
      { headers: { Range: 'bytes=0-15' } });
    assert.equal(media.status, 206);
    assert.deepEqual(Buffer.from(await media.arrayBuffer()),
      (clip.kind === 'video' ? VALID_MP4_BUFFER : VALID_WAV_BUFFER).subarray(0, 16));
    assert.equal((await post('/template-media', clip)).status, 200);
  }
  // Older editor saves kept only the audio node and its placeholder path.
  delete clips[1].thumbnailUrl;
  const result = await post('/stitch?wait=1', { nodeId: 'ed', timeline: { ...timeline, clips } });
  assert.equal(result.status, 200, await result.text());
  assert.equal((await stitch()).status, 200);
  assert.deepEqual(calls, [video.url, audio.url]);
});

test('cancelling a template preview during download returns no content and allows retry', async t => {
  const { post, connect, respond } = await fixture(t);
  const video = remote('video', 'v.mp4');
  await connect(video);
  const clip = { kind: 'video', assetPath: video.relativePath, sourceNodeId: 'n0' };
  const controller = new AbortController();
  respond(() => {
    controller.abort();
    throw controller.signal.reason;
  });
  assert.equal((await post('/template-media', clip, controller.signal)).status, 204);
  respond(() => new Response(new Uint8Array(VALID_MP4_BUFFER)));
  assert.equal((await post('/template-media', clip)).status, 200);
});

test('preview requires a matching trusted output, disambiguates paths and allows retry', async t => {
  const { post, connect, calls, respond } = await fixture(t);
  const video = remote('video', 'v.mp4');
  const other = { ...video, url: cdn + '/another.mp4' };
  const clip = { kind: 'video', assetPath: video.relativePath };
  await connect(video, other, { ...video, url: 'https://example.invalid/video.mp4' });
  for (const patch of [{}, { sourceNodeId: 'n2' }, { sourceNodeId: 'n1', thumbnailUrl: video.url },
    { sourceProjectId: 'other', sourceNodeId: 'n0' }, { thumbnailUrl: cdn + '/unknown.mp4?signature=private' }]) {
    const result = await post('/template-media', { ...clip, ...patch });
    assert.equal(result.status, 400);
    assert.doesNotMatch(await result.text(), /signature|private/);
  }
  assert.deepEqual(calls, []);
  const preview = () => post('/template-media', { ...clip, sourceNodeId: 'n1' });
  respond(() => new Response(null, { status: 403 }));
  assert.equal((await preview()).status, 400);
  respond(() => new Response(new Uint8Array(VALID_MP4_BUFFER)));
  assert.equal((await preview()).status, 200);
  assert.equal((await post('/template-media', { ...clip, thumbnailUrl: video.url })).status, 200);
  assert.deepEqual(calls, [other.url, other.url, video.url]);
});

test('OPEND-7525: first-party origins match the active environment for audio and video only', () => {
  const script = `
    import { isTemplateMedia } from './shared/media-refs.ts';
    const allowed = (kind, host, file) => isTemplateMedia({ kind, relativePath: 'remote/' + file, url: 'https://' + host + '/' + file });
    console.log([allowed('video','r.open-design.ai','v.mp4'), allowed('audio','releases.open-design.ai','a.mp3'),
      allowed('image','r.open-design.ai','i.webp'), allowed('image','libtv-res.liblib.art','a.wav'),
      allowed('image','libtv-res.liblib.art','i.webp')].join(','));
  `;
  const run = (mode: string) => execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script],
    { env: { OPENTV_API_ENV: mode } }).toString().trim();
  assert.equal(run('test'), 'false,false,false,false,true');
  assert.equal(run('prod'), 'true,true,false,false,true');
});

test('OPEND-7525: checking remote template outputs is offline and local or unsafe inputs stay blocked', async t => {
  const { connect, calls, health, stitch } = await fixture(t);
  const video = remote('video', 'v-1.mp4');
  await connect(video, remote('audio', 'bgm.wav'));
  assert.deepEqual(await health(), {});
  for (const patch of [
    { url: undefined }, { url: 'http://127.0.0.1/v.mp4' }, { url: cdn + '.example.org/v.mp4' },
    { url: 'https://user@libtv-res.liblib.art/v.mp4' }, { url: 'https://libtv-res.liblib.art:444/v.mp4' },
    { url: 'blob:' + video.url },
    { relativePath: 'assets/videos/deleted.mp4' }, { sourceProjectId: 'other-project' },
  ]) {
    await connect({ ...video, ...patch });
    assert.equal(Object.keys(await health()).length, 1);
    assert.equal((await stitch()).status, 400);
  }
  assert.deepEqual(calls, []);
});

test('OPEND-7525: Quick Stitch downloads once, validates and reuses project-local video and audio', async t => {
  const { project, calls, connect, health, stitch } = await fixture(t);
  const video = remote('video', 'v-1.mp4');
  const audio = remote('audio', 'bgm.wav');
  await connect(video, audio);
  for (let i = 0; i < 2; i++) {
    const res = await stitch();
    assert.equal(res.status, 200, await res.text());
    assert.deepEqual(calls, [video.url, audio.url]);
  }
  const cache = path.join(project.rootDir, 'assets/.template-media');
  const names = await readdir(cache);
  assert.equal(names.length, 2);
  const cachedVideo = path.join(cache, names.find(name => name.endsWith('.mp4'))!);
  assert.deepEqual(await readFile(cachedVideo), VALID_MP4_BUFFER);
  // A project import may have supplied a cache file instead of a previous stitch.
  await writeFile(cachedVideo, '#EXTM3U\n');
  assert.match(JSON.stringify((await health())['video:remote/v-1.mp4']), /Invalid template media/);
  assert.equal((await stitch()).status, 400);
  assert.equal(calls.length, 2);
  const other = { ...video, url: cdn + '/new.mp4' };
  await connect(other, video);
  assert.deepEqual(await health(), {});
  await connect(other);
  assert.equal((await stitch()).status, 200);
  assert.deepEqual(calls, [video.url, audio.url, other.url]);
});

test('OPEND-7525: the lazy template and media catalog preserves existing error messages', () => {
  registerTemplateMediaMessage(templateMediaMessage);
  assert.equal(formatUserError('Source asset not found', 'zh-CN'), '未找到源素材文件，请确认素材未被删除');
  assert.match(formatUserError('Uploaded file cannot be empty', 'zh-CN'), /上传文件无效.*50 MB/);
  assert.equal(formatUserError('Template not found', 'zh-CN'), '未找到该模板，请刷新后重试');
  assert.equal(formatUserError('Failed to instantiate template', 'zh-CN'), '打开模板失败，请稍后重试');
  assert.equal(formatUserError('Template name is required', 'en-US'), 'Template name is required.');
  // A ZIP with several project folders explains itself instead of the generic invalid-archive text.
  const multiple = 'Invalid archive: contains 2 project folders. Import one project at a time.';
  assert.equal(formatUserError(multiple, 'zh-CN', { context: 'toast' }), '压缩包里有多个项目文件夹，请每次只导入一个项目');
  assert.equal(formatUserError(multiple, 'en-US', { context: 'toast' }),
    'This archive contains more than one project folder. Import one project at a time.');
  assert.match(formatUserError(multiple, 'ja-JP', { context: 'toast' }), /複数のプロジェクトフォルダ/);
});

test('OPEND-7525: failed downloads never poison the cache or expose signed URLs', async t => {
  const { root, project, connect, health, stitch, respond, calls } = await fixture(t);
  await connect({ ...remote('video', 'v.mp4'), url: cdn + '/v.mp4?signature=private' });
  registerTemplateMediaMessage(templateMediaMessage);
  for (const response of [new Response(null, { status: 403 }), new Response('#EXTM3U\n'),
    new Response('short', { headers: { 'Content-Length': String(2 ** 32) } })]) {
    respond(() => response);
    const res = await stitch();
    const text = await res.text();
    assert.equal(res.status, 400);
    const rawError = JSON.parse(text).error;
    assert.match(formatUserError(rawError, 'zh-CN', { context: 'toast' }), /模板.*(下载|损坏|过大)/);
    assert.match(formatUserError(rawError, 'ja-JP', { context: 'toast' }), /テンプレートの素材/);
    assert.match(formatUserError(rawError, 'ko-KR', { context: 'toast' }), /템플릿 미디어/);
    assert.match(formatUserError(rawError, 'en-US', { context: 'toast' }), /template media/i);
    assert.doesNotMatch(text, /signature|private/);
    assert.deepEqual(await health(), {});
  }
  assert.equal(calls.length, 3);
  const cache = path.join(project.rootDir, 'assets/.template-media');
  assert.deepEqual(await readdir(cache), []);
  await rm(cache, { recursive: true });
  await symlink(root, cache, 'dir');
  assert.equal((await stitch()).status, 400);
  assert.equal(calls.length, 3);
});

test('OPEND-7525: legacy trusted template origins share the restricted video and audio cache', async t => {
  const { project, calls, connect, health, stitch } = await fixture(t);
  const video = { ...remote('video', 'legacy-video.mp4'), url: 'https://files.tapnow.media/legacy-video.mp4' };
  const audio = { ...remote('audio', 'legacy-bgm.wav'), url: 'https://liblibai-online.liblib.cloud/legacy-bgm.wav' };
  await connect(video, audio);
  assert.deepEqual(await health(), {});
  const res = await stitch();
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual(calls, [video.url, audio.url]);
  const cache = path.join(project.rootDir, 'assets/.template-media');
  const names = await readdir(cache);
  assert.deepEqual(names.map(mimeTypeFromFilename).sort(), ['audio/wav', 'video/mp4']);
  const cachedAudio = path.join(cache, names.find(name => name.endsWith('.wav'))!);
  await writeFile(cachedAudio, '#EXTM3U\n');
  assert.match(JSON.stringify((await health())['audio:remote/legacy-bgm.wav']), /Invalid template media/);
  assert.equal((await stitch()).status, 400);
  assert.equal(calls.length, 2);
});

test('OPEND-7525: invalid paths cannot silently drop an audio track from a valid mix', async t => {
  const { connect, stitch, calls } = await fixture(t);
  const video = remote('video', 'v-1.mp4');
  await connect(video, { ...remote('audio', 'bad.wav'), relativePath: 'remote/../bad.wav' });
  const result = await stitch();
  assert.equal(result.status, 400);
  assert.match(await result.text(), /bad.wav/);
  assert.ok(!calls.some(url => url.endsWith('bad.wav')));
});
