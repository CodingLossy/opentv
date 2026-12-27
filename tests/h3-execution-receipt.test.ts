import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { handleMcpHttp } from '../server/mcp/http.ts';
import { createDefaultMcpDeps, createOpenTvMcpServer } from '../server/mcp/tools.ts';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

async function isolateHome(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'h3 receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  return root;
}

async function fixture(t: TestContext, transport: 'http' | 'stdio', batchCount = 1, engine?: 'sglang' | 'tela') {
  const root = await isolateHome(t);
  const configPath = path.join(root, 'config.json');
  const weights = path.join(root, 'weights');
  const bin = path.join(root, 'mock-ncnn');
  const providerId = 'local-minimax-h3';
  await writeFile(configPath, JSON.stringify({ providers: [{
    id: providerId, name: 'fixture', kind: 'local-video', enabled: true,
    baseUrl: engine ? 'http://127.0.0.1:8188' : 'h3ncnn://' + weights,
    notes: engine ? 'engine=' + engine : 'engine=h3-ncnn;h3ncnnBin=' + bin,
  }] }));
  const deps = createDefaultMcpDeps({ projectsRoot: root, configPath, transport, templatesPath: path.join(root, 'templates.json') });
  const { project, canvas } = await deps.projectStore.createProject({ name: 'H3' });
  const { node } = await deps.projectStore.addNode(project.id, canvas.id, {
    type: 'video', data: { model: 'local/minimax-h3-fl2va', providerId, prompt: 'synthetic', batchCount },
  });
  const ids = { projectId: project.id, canvasId: canvas.id, nodeId: node.id };
  const stats = { dispatched: 0, launches: 0, fail: false, errors: [] as string[] };
  const generate = deps.providers.generateVideo.bind(deps.providers);
  t.mock.method(deps.providers, 'generateVideo', async (req: Parameters<typeof generate>[0]) => {
    try {
      const result = await generate({ ...req, beforeDispatch: async (...args) => {
        await req.beforeDispatch?.(...args);
        stats.dispatched++;
      } });
      if (batchCount > 1) await rm(weights, { recursive: true, force: true });
      return result;
    } catch (error) {
      stats.errors.push((error as Error).message);
      throw error;
    }
  });
  const original = childProcess.spawn;
  const mock = t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: childProcess.SpawnOptions) => {
    if (file !== bin) return original(file, args, opts);
    stats.launches++;
    const script = stats.fail ? 'process.exit(2)' :
      'require("node:fs").writeFileSync(process.argv[1],Buffer.from(process.argv[2],"base64"))';
    return original(process.execPath, ['-e', script, args[args.indexOf('-o') + 1], VALID_MP4_BUFFER.toString('base64')], opts);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  async function install() {
    for (const name of ['processor/vocab.txt', 'vae/decoder', 'audio_vae/decoder', 'transformer/fl2va/transformer-core']) {
      const file = path.join(weights, name);
      await mkdir(path.dirname(file), { recursive: true });
      for (const suffix of name.endsWith('.txt') ? [''] : ['.ncnn.param', '.ncnn.bin']) await writeFile(file + suffix, 'fixture');
    }
  }

  const input = new PassThrough();
  const output = new PassThrough();
  const server = createOpenTvMcpServer(deps);
  type Reply = { isError?: boolean };
  const pending = new Map<number, (reply: Reply) => void>();
  if (transport === 'stdio') {
    output.on('data', chunk => {
      const reply = JSON.parse(chunk.toString());
      pending.get(reply.id)?.(reply.result ?? reply.error);
      pending.delete(reply.id);
    });
    await server.connect(new StdioServerTransport(input, output));
    t.after(() => server.close());
  }
  const headers: Record<string, string> = { host: '127.0.0.1:9876', 'content-type': 'application/json' };
  const http = (method: string, body?: string) => handleMcpHttp(new Request('http://127.0.0.1:9876/mcp',
    { method, headers, body }), { ...deps, store: deps.projectStore, peer: { remoteAddress: '127.0.0.1', localPort: 9876 } });
  let id = 0;
  async function send(method: string, params: object): Promise<Reply> {
    const body = JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id });
    if (transport === 'stdio') {
      const reply = new Promise<Reply>(resolve => pending.set(id, resolve));
      input.write(body + '\n');
      return reply;
    }
    const response = await http('POST', body);
    const session = response.headers.get('mcp-session-id');
    if (session) headers['mcp-session-id'] = session;
    return (await response.json()).result;
  }
  await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  if (transport === 'http') t.after(async () => { await http('DELETE'); });
  const run = (idempotencyKey: string) => send('tools/call', { name: 'opentv_run_node', arguments: { ...ids, idempotencyKey } });
  return { stats, run, install, weights };
}

for (const engine of ['sglang', 'tela'] as const) {
  test(engine + ' missing video model allows a same-key retry after loading it', async t => {
    const { stats, run } = await fixture(t, 'stdio', 1, engine);
    let model = 'MiniMax-H3-Image';
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      calls.push(init.method + ' ' + route);
      if (route === '/v1/models') return Response.json({ data: [{ id: model }] });
      if (route === '/v1/videos') return Response.json({ data: [{ b64_json: VALID_MP4_BUFFER.toString('base64') }] });
      assert.fail(route);
    });
    assert.equal((await run('one')).isError, true);
    assert.deepEqual(calls, ['GET /v1/models']);
    assert.equal(stats.dispatched, 0);
    model = 'MiniMax-H3-FL2VA';
    const retry = await run('one');
    assert.ok(!retry.isError, JSON.stringify(stats.errors));
    assert.equal((await run('one')).isError, true);
    assert.equal(stats.dispatched, 1);
    assert.deepEqual(calls, ['GET /v1/models', 'GET /v1/models', 'POST /v1/videos']);
  });
}

for (const transport of ['http', 'stdio'] as const) {
  test(transport + ' missing weights do not consume the node or its key', async t => {
    const { stats, run, install } = await fixture(t, transport);
    for (const key of ['one', 'one', 'two']) assert.equal((await run(key)).isError, true);
    assert.deepEqual([stats.errors.length, stats.dispatched, stats.launches], [3, 0, 0]);
    assert.ok(stats.errors.every(message => message.includes('weights not found')));
    for (const message of stats.errors) assert.doesNotMatch(message, /setup-h3|weights not found in/);
    await install();
    assert.equal(stats.launches, 0);
    assert.ok(!(await run('three')).isError);
    assert.equal((await run('three')).isError, true);
    assert.deepEqual([stats.dispatched, stats.launches], [1, 1]);
  });
  test(transport + ' a key released before dispatch can be used after repair', async t => {
    const { stats, run, install } = await fixture(t, transport);
    assert.equal((await run('one')).isError, true);
    await install();
    assert.ok(!(await run('one')).isError);
    assert.deepEqual([stats.errors.length, stats.dispatched, stats.launches], [1, 1, 1]);
  });
  test(transport + ' a failed preflight later in a batch keeps the receipt', async t => {
    const { stats, run, install } = await fixture(t, transport, 2);
    await install();
    assert.equal((await run('one')).isError, true);
    assert.deepEqual([stats.errors.length, stats.dispatched, stats.launches], [1, 1, 1]);
    await install();
    for (const key of ['one', 'two']) assert.equal((await run(key)).isError, true);
    assert.deepEqual([stats.errors.length, stats.dispatched, stats.launches], [1, 1, 1]);
  });
  test(transport + ' an unknown result after dispatch blocks same and new keys', async t => {
    const { stats, run, install } = await fixture(t, transport);
    await install();
    stats.fail = true;
    for (const key of ['one', 'one', 'two']) assert.equal((await run(key)).isError, true);
    assert.deepEqual([stats.errors.length, stats.dispatched, stats.launches], [1, 1, 1]);
  });
}

test('a failed video dispatch guard blocks media access and job submission', async t => {
  const home = await isolateHome(t);
  const h3Bin = path.join(home, 'h3');
  const h3Models = path.join(home, 'h3-models');
  await mkdir(h3Models);
  await writeFile(path.join(h3Models, 'fixture'), 'weights');
  await writeFile(h3Bin, '#!/usr/bin/env node\nprocess.exit(0);');
  await chmod(h3Bin, 0o755);
  const originalSpawn = childProcess.spawn;
  const spawnMock = t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: childProcess.SpawnOptions) =>
    file === h3Bin ? originalSpawn(process.execPath, ['-e', 'process.exit(0)'], opts) : originalSpawn(file, args, opts));
  syncBuiltinESMExports();
  t.after(() => { spawnMock.mock.restore(); syncBuiltinESMExports(); });
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method + ' ' + new URL(url).pathname);
    return Response.json({});
  });
  const stopped = new Error('blocked by guard');
  for (const engine of ['h3c', 'sglang', 'tela', 'freevideo', 'comfyui']) {
    const h3Notes = engine === 'h3c' ? `engine=h3c;h3cBin=${h3Bin};h3cModelDir=${h3Models}` : undefined;
    const discoverModels = engine === 'sglang' || engine === 'tela';
    await assert.rejects(generateLocalVideo({
      ...(engine === 'h3c' ? { baseUrl: 'h3c://' + h3Models } : {}),
      notes: h3Notes ?? 'engine=' + engine, model: 'local/minimax-h3-fl2va', prompt: 'fixture',
      ...(discoverModels ? { image: 'http://127.0.0.1:8188/frame.png' } : {}),
      beforeDispatch: async () => { throw stopped; },
    }), error => error === stopped);
    const expected = discoverModels ? ['GET /v1/models'] : ['GET /object_info'];
    assert.deepEqual(calls.splice(0), engine === 'h3c' ? [] : expected);
  }
});
