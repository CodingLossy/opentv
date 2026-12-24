import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';
import { ProviderService } from '../server/providers/store.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

for (const engine of ['tela', 'sglang'] as const) {
  test(engine + ' rejects empty videos and error documents before saving files or cleaning up the job', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'local-video-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = join(dir, 'take.mp4');
    const second = join(dir, 'take-2.mp4');
    await writeFile(target, 'first take');
    await writeFile(second, 'second take');
    const valid = VALID_MP4_BUFFER.toString('base64');
    let result: object = {};
    let polled: object = { data: [{ b64_json: '' }] };
    let content: 'empty' | 'html' | 'video' = 'empty';
    const calls: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      const route = req.method + ' ' + req.url;
      const json = (value: object) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      if (route === 'GET /v1/models') return json({ data: [] });
      calls.push(route);
      if (route === 'POST /v1/videos') return json({ id: 'job', status: 'completed', ...result });
      if (route === 'GET /v1/videos/job') return json({ status: 'completed', ...polled });
      if (route === 'GET /valid.mp4' || (route === 'GET /v1/videos/job/content' && content === 'video')) {
        return res.writeHead(200, { 'Content-Type': 'video/mp4; charset=binary' }).end(VALID_MP4_BUFFER);
      }
      if (route === 'GET /empty.mp4') return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end();
      if (route === 'GET /error.mp4') return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(' \n{"error":"private-detail"}');
      if (route === 'GET /fallback') return res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(VALID_MP4_BUFFER);
      if (route === 'GET /v1/videos/job/content' && content === 'html') {
        return res.writeHead(200, { 'Content-Type': 'text/html' }).end('\uFEFF\n<!DOCTYPE html><html>private-detail</html>');
      }
      if (route === 'GET /v1/videos/job/content') return res.writeHead(204).end();
      if (route === 'DELETE /v1/videos/job') return res.writeHead(204).end();
      return res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const providerId = 'local-minimax-h3';
    const config = join(dir, 'config.json');
    await writeFile(config, JSON.stringify({ providers: [{
      id: providerId, name: 'Local', kind: 'local-video', enabled: true,
      notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:' + address.port,
    }] }));
    const service = new ProviderService(config);
    const run = () => service.generateVideo({
      providerId, requiredProviderId: providerId, model: 'local-h3', prompt: 'rain', saveToPath: target,
    });

    for (const [body, downloads, contentType] of [
      [{}, ['GET /v1/videos/job/content'], 'html'],
      [{ video_url: '/error.mp4' }, ['GET /error.mp4']],
      [{ data: [{ b64_json: valid }, { url: '/error.mp4' }] }, ['GET /error.mp4']],
      [{ data: [{ b64_json: Buffer.from('<html>private-detail</html>').toString('base64') }] }, []],
      [{ data: [{ b64_json: Buffer.from('[{"error":"private-detail"}]').toString('base64') }] }, []],
      [{ video_url: '/empty.mp4' }, ['GET /empty.mp4']],
      [{ data: [{ b64_json: valid }, { url: '/empty.mp4' }] }, ['GET /empty.mp4']],
      [{ data: [{ b64_json: '  ' }] }, []],
      [{ data: [{ b64_json: valid }, { b64_json: '' }] }, []],
      [{ data: [{}, { b64_json: valid }] }, []],
      [{ data: [{ b64_json: valid }, { url: '' }] }, []],
      [{ data: [null, { b64_json: valid }] }, []],
      [{ data: [{ url: '  ' }, { b64_json: valid }] }, []],
      [{ data: [{ url: '/valid.mp4' }, {}] }, []],
      [{}, ['GET /v1/videos/job/content']],
      [{ data: [{ b64_json: '' }] }, ['GET /v1/videos/job/content']],
    ] as const) {
      result = body;
      content = contentType ?? 'empty';
      calls.length = 0;
      await assert.rejects(run(), error => {
        assert.equal((error as NodeJS.ErrnoException).code, 'LOCAL_OUTPUT_INVALID');
        assert.doesNotMatch(String(error), /private-detail/);
        assert.equal(localDiagnostics(engine, error, true).local_failure_source, 'output');
        return true;
      });
      assert.deepEqual(calls, ['POST /v1/videos', ...downloads]);
      assert.equal(await readFile(target, 'utf8'), 'first take');
      assert.equal(await readFile(second, 'utf8'), 'second take');
    }

    // A single empty inline field can be a placeholder for a separate download.
    content = 'video';
    const data = [{ b64_json: '' }];
    for (const [body, downloads] of [
      [{ data, video_url: '/valid.mp4' }, ['GET /valid.mp4']],
      [{ video_url: '/fallback' }, ['GET /fallback']],
      [{ data: [{}], video_url: '/valid.mp4' }, ['GET /valid.mp4']],
      [{ data }, ['GET /v1/videos/job/content']],
      [{ data, status: 'queued' }, ['GET /v1/videos/job', 'GET /v1/videos/job/content']],
    ] as const) {
      result = body;
      calls.length = 0;
      await writeFile(target, 'first take');
      const { outputs } = await run();
      assert.equal(outputs.length, 1);
      assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
      assert.equal(await readFile(second, 'utf8'), 'second take');
      assert.deepEqual(calls, ['POST /v1/videos', ...downloads, ...(engine === 'tela' ? ['DELETE /v1/videos/job'] : [])]);
    }

    // Empty slots on submission can still resolve to a complete batch on the next poll.
    result = { data: [{}, {}], status: 'queued' };
    polled = { data: [{ b64_json: valid }, { b64_json: '', url: '/valid.mp4' }] };
    calls.length = 0;
    const { outputs } = await run();
    assert.deepEqual(outputs.map(output => output.mimeType), ['video/mp4', 'video/mp4']);
    assert.deepEqual(outputs.map(output => output.sourceUrl && new URL(output.sourceUrl).pathname), [undefined, '/valid.mp4']);
    assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
    assert.deepEqual(await readFile(second), VALID_MP4_BUFFER);
    assert.deepEqual(calls, ['POST /v1/videos', 'GET /v1/videos/job', 'GET /valid.mp4', ...(engine === 'tela' ? ['DELETE /v1/videos/job'] : [])]);
  });
}
