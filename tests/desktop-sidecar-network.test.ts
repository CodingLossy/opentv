import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { localCertificates, tunnelProxy } from './fixtures/byok-tls.ts';
import { registerHooks } from 'node:module';
import * as tls from 'node:tls';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildExternalAgentEnv } from '../server/agents/environment.ts';
import { installDesktopNetwork } from '../server/desktop-proxy.ts';
import { endpoints } from '../shared/api-environment.ts';
import { mergeProxyAwareEnv, parseMacosScutilProxyOutput, parseWindowsInternetSettingsProxyOutput } from '../desktop/src/proxy-env.ts';
import { prepareNetwork, sidecarNetworkEnv } from '../desktop/src/sidecar-proxy.ts';
import { DesktopSidecarManager } from '../desktop/src/sidecar.ts';

const run = promisify(execFile);
const cleanEnv = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
  ELECTRON_RUN_AS_NODE: '1',
};
const noSettings = async () => ({});

async function listen(t: TestContext, server: http.Server | https.Server) {
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return '127.0.0.1:' + address.port;
}

function isolateNetwork(t: TestContext, overrides: NodeJS.ProcessEnv = {}) {
  const original = process.env;
  process.env = { ...cleanEnv, NO_PROXY: 'internal.test', ...overrides };
  t.after(() => { process.env = original; });
}

test('managed sidecar receives the PAC result before Node starts and bypasses loopback', async t => {
  const module = new URL('../server/desktop-proxy.ts', import.meta.url);
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-network-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'server'));
  await writeFile(path.join(root, 'server', 'index.mjs'), `
    import http from 'node:http';
    const { OPENTV_EXTRA_CA_CERTS, HOST, PORT, NODE_USE_SYSTEM_CA, HTTPS_PROXY, NO_PROXY } = process.env;
    (await import('${module.href}')).installDesktopNetwork(process);
    const { NODE_USE_ENV_PROXY } = process.env;
    const server = http.createServer((req, res) => res.end(JSON.stringify({
      projects: process.env.OPENTV_PROJECTS_DIR, source: process.env.OPENTV_PROJECTS_DIR_SOURCE,
      ok: true, pid: process.pid, OPENTV_EXTRA_CA_CERTS, NODE_USE_ENV_PROXY, NODE_USE_SYSTEM_CA, HTTPS_PROXY, NO_PROXY, flags: process.execArgv,
    }))).listen(+PORT, HOST, () => process.send({ type: 'opentv:ready', url: 'http://' + HOST + ':' + server.address().port }));
    process.on('message', msg => {
      if (msg === 'opentv:shutdown') process.exit(0);
      if (msg === 'opentv:rss') process.send({ type: 'opentv:rss', rss: 321 });
      if (msg.type === 'diagnostics') process.send({ type: 'archive', id: msg.id, data: 'emlw' });
    });
  `);
  const extraCa = path.join(root, 'company roots.pem');
  await writeFile(extraCa, tls.rootCertificates[0]);
  isolateNetwork(t);
  const manager = new DesktopSidecarManager({
    appRoot: root, projectsDir: root, projectsSource: 'config', preferredPort: 0, packaged: true,
    proxyOptions: { readSystem: noSettings }, extraCa,
    resolveProxy: async () => 'PROXY 127.0.0.1:7890; DIRECT',
  });
  t.after(() => manager.stop());
  let probes = 0;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith('/sidecar-network.ts') && ++probes <= 3) {
        return { shortCircuit: true, url: 'data:text/javascript,throw new Error("health module unavailable")' };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { apiOrigin } = await manager.start();
  assert.equal(probes, 0, 'IPC startup does not load HTTP probes');
  const warning = t.mock.method(console, 'warn', () => {});
  assert.equal(await manager.healthy(), true, 'a missing module must not restart a connected child');
  assert.equal(await manager.readRss(), undefined, 'a missing probe skips the memory sample');
  assert.equal(await manager.archive(), undefined, 'local diagnostics can proceed without the sidecar');
  assert.equal(probes, 3);
  assert.equal(warning.mock.callCount(), 3);
  warning.mock.restore();
  assert.equal(await manager.healthy(), true);
  assert.equal(await manager.readRss(), 321);
  assert.equal((await manager.archive())?.toString(), 'zip');
  const env = await (await fetch(apiOrigin)).json();
  assert.deepEqual(env.flags, [], 'packaged launch expects the entry immediately after the executable');
  assert.equal(env.projects, root);
  assert.equal(env.source, 'config');
  assert.equal(env.OPENTV_EXTRA_CA_CERTS, extraCa);
  assert.equal(process.env.OPENTV_EXTRA_CA_CERTS, undefined);
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(env.NODE_USE_SYSTEM_CA, '1');
  for (const host of ['internal.test', 'localhost', '127.0.0.1', '[::1]']) {
    assert.ok(env.NO_PROXY.split(',').includes(host));
  }
});

test('development log redaction is available before managed spawn but stays out of packaged startup', async t => {
  isolateNetwork(t);
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-dev-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'server'));
  await writeFile(path.join(root, 'server', 'index.mjs'), 'process.exit(1)');
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith('/sidecar-network.ts')) {
        return { shortCircuit: true, url: 'data:text/javascript,throw new Error("development tools unavailable")' };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const manager = new DesktopSidecarManager({
    appRoot: root, projectsDir: root, preferredPort: 0, proxyOptions: { readSystem: noSettings },
    onSpawn: () => assert.fail('must not spawn without log redaction'),
  });
  t.after(() => manager.stop());
  await assert.rejects(manager.start(), /development tools unavailable/);
});

test('external development startup loads the health probe and waits for a successful response', async t => {
  let requests = 0;
  const address = await listen(t, http.createServer((req, res) => {
    assert.equal(req.url, '/api/health?media=0');
    res.writeHead(++requests === 1 ? 503 : 200).end();
  }));
  const apiOrigin = 'http://' + address;
  const appUrl = 'http://localhost:5173';
  isolateNetwork(t, { OPENTV_DESKTOP_DEV_URL: appUrl, OPENTV_DESKTOP_API_URL: apiOrigin });
  const manager = new DesktopSidecarManager({ appRoot: '.', projectsDir: '.' });
  assert.deepEqual(await manager.start(), { apiOrigin, appUrl, managed: false });
  assert.equal(requests, 2);
});

test('managed probes reject a bad identity, malformed body or failed response on the preferred port', async t => {
  const { checkServerHealth } = await import('../desktop/src/sidecar-network.ts');
  let body = 'other process';
  let status = 200;
  const address = await listen(t, http.createServer((_req, res) => res.writeHead(status).end(body)));
  const origin = 'http://' + address;
  assert.equal(await checkServerHealth(origin), true);
  for (body of ['not JSON', '{}', '{"ok":false,"pid":123}', '{"ok":true,"pid":456}', ' '.repeat(65536) + '{"ok":true,"pid":123}']) {
    assert.equal(await checkServerHealth(origin, 123), false);
  }
  body = '{"ok":true,"pid":123}';
  status = 503;
  assert.equal(await checkServerHealth(origin, 123), false);
  status = 200;
  assert.equal(await checkServerHealth(origin, 123), true);
});

test('fixed proxy fallback preserves system exceptions and explicit shell overrides', async () => {
  const mac = parseMacosScutilProxyOutput(`
    HTTPEnable : 1
    HTTPProxy : 127.0.0.1
    HTTPPort : 7890
    HTTPSEnable : 1
    HTTPSProxy : ::1
    HTTPSPort : 8888
    ExceptionsList : <array> {
      0 : *.corp.test
    }
  `);
  const env = await sidecarNetworkEnv({
    HTTP_PROXY: 'http://old:9000', http_proxy: 'http://override:9001',
    NO_PROXY: 'lan.test', no_proxy: 'dev.test',
  }, async () => { throw new Error('unavailable'); }, async () => mac);
  assert.equal(mac.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.HTTP_PROXY, 'http://override:9001');
  assert.equal(env.HTTPS_PROXY, 'http://[::1]:8888');
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,[::1],::1,.corp.test,lan.test,dev.test');
  const win = parseWindowsInternetSettingsProxyOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=proxy:3128;https=proxy:3129
    ProxyOverride  REG_SZ    *.corp.test;<local>
  `);
  const normalized = mergeProxyAwareEnv('win32', win);
  assert.equal(normalized.HTTP_PROXY, 'http://proxy:3128');
  assert.equal(normalized.HTTPS_PROXY, 'http://proxy:3129');
  assert.equal(normalized.http_proxy, undefined);
  assert.ok(normalized.NO_PROXY?.includes('.corp.test'));
  assert.equal(mergeProxyAwareEnv('linux', { no_proxy: '*' }).NO_PROXY, '*');
});

test('PAC respects route order and protocol, falling back on timeout', async () => {
  const fixed = async () => ({ HTTPS_PROXY: 'http://proxy:1234' });
  const env = await sidecarNetworkEnv({}, async url => url === endpoints.api
    ? 'SOCKS5 unsupported:1080; HTTPS secure:8443; DIRECT' : 'PROXY plain:3128', fixed);
  assert.equal(env.HTTPS_PROXY, 'https://secure:8443');
  assert.equal(env.HTTP_PROXY, 'http://plain:3128');
  const stalled = await sidecarNetworkEnv({}, () => new Promise(() => {}), fixed, 10);
  assert.equal(stalled.HTTPS_PROXY, 'http://proxy:1234');
  const invalid = await sidecarNetworkEnv({}, async () => 'PROXY broken:99999; SOCKS5 unsupported:1080', noSettings);
  assert.equal(invalid.HTTPS_PROXY, undefined);
  const broken = await sidecarNetworkEnv({ HTTP_PROXY: 'http://broken:99999', HTTPS_PROXY: 'socks5://proxy:1080' }, undefined, noSettings);
  assert.equal(broken.http_proxy, undefined);
  assert.equal(broken.HTTPS_PROXY, undefined);
});

test('DIRECT supersedes stale manual proxies unless the API matches a system exception', async () => {
  const host = new URL(endpoints.api).hostname;
  const fixed = async () => ({
    HTTP_PROXY: 'http://stale:8080', HTTPS_PROXY: 'http://stale:8080', NO_PROXY: `*.corp.test;${host}.invalid`,
  });
  const env = await sidecarNetworkEnv({ NO_PROXY: host }, async () => 'DIRECT; PROXY ignored:8080', fixed);
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.HTTP_PROXY, undefined);
  assert.ok(env.NO_PROXY?.split(',').includes(host));

  const scoped = await sidecarNetworkEnv({}, async () => 'DIRECT', async () => ({
    ...await fixed(), NO_PROXY: `*.corp.test;${host}:443`,
  }));
  assert.equal(scoped.HTTP_PROXY, undefined);
  assert.equal(scoped.HTTPS_PROXY, 'http://stale:8080');
});

test('split PAC overrides stale manual proxies even when the API is direct', async () => {
  const host = new URL(endpoints.api).hostname;
  const env = await sidecarNetworkEnv({}, async url => {
    if (url === 'https://api.openai.com') return 'PROXY pac-proxy:8888';
    if (url === 'http://api.openai.com') return 'PROXY pac-http:8080';
    return 'DIRECT';
  }, async () => ({ HTTP_PROXY: 'http://stale:8080', HTTPS_PROXY: 'http://stale:8080' }));
  assert.equal(env.HTTPS_PROXY, 'http://pac-proxy:8888');
  assert.equal(env.HTTP_PROXY, 'http://pac-http:8080');
  assert.ok(env.NO_PROXY?.split(',').includes(host));
});

test('a stalled HTTP lookup does not delay the HTTPS comparison past the deadline', async () => {
  const env = await sidecarNetworkEnv({}, async url => {
    if (url.startsWith('http:')) return new Promise<string>(() => {});
    return url === endpoints.api ? 'DIRECT' : 'PROXY pac:8888';
  }, async () => ({ HTTP_PROXY: 'http://fallback:8080', HTTPS_PROXY: 'http://stale:8080' }), 50);
  assert.equal(env.HTTP_PROXY, 'http://fallback:8080');
  assert.equal(env.HTTPS_PROXY, 'http://pac:8888');
});

test('DIRECT keeps fixed proxies for other hosts and bypasses only the direct API routes', async () => {
  const host = new URL(endpoints.api).hostname;
  const suffix = host.slice(host.indexOf('.'));
  const fixed = async () => ({
    HTTP_PROXY: 'http://plain:3128', HTTPS_PROXY: 'http://secure:8443', NO_PROXY: `*${suffix}`,
  });
  const direct = await sidecarNetworkEnv({ NO_PROXY: 'lan.test' }, async () => 'DIRECT; PROXY ignored:5678', fixed);
  assert.equal(direct.HTTP_PROXY, 'http://plain:3128');
  assert.equal(direct.HTTPS_PROXY, 'http://secure:8443');
  assert.equal(direct.NO_PROXY, `localhost,127.0.0.1,[::1],::1,${suffix},${host},lan.test`);
  assert.equal(direct.NODE_USE_SYSTEM_CA, '1');

  for (const port of [80, 443]) {
    const directUrl = port === 443 ? endpoints.api : endpoints.api.replace(/^https:/, 'http:');
    const mixed = await sidecarNetworkEnv({}, async url => {
      if (url === directUrl || new URL(url).hostname !== host) return 'DIRECT';
      return 'PROXY routed:8080';
    }, async () => ({ ...await fixed(), NO_PROXY: `${host}:${port}` }));
    assert.equal(mixed.HTTP_PROXY, port === 80 ? 'http://plain:3128' : 'http://routed:8080');
    assert.equal(mixed.HTTPS_PROXY, port === 443 ? 'http://secure:8443' : 'http://routed:8080');
    assert.ok(mixed.NO_PROXY?.split(',').includes(`${host}:${port}`));
    assert.ok(!mixed.NO_PROXY?.split(',').includes(host));
  }
});

test('explicit shell proxies retain priority over system DIRECT', async () => {
  const env = await sidecarNetworkEnv({ http_proxy: 'http://manual:8080' }, async () => 'DIRECT', noSettings);
  assert.equal(env.HTTP_PROXY, 'http://manual:8080');
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,[::1],::1');
});

test('PAC-only split routing keeps the API direct and proxies third-party HTTPS', async () => {
  const host = new URL(endpoints.api).hostname;
  const env = await sidecarNetworkEnv({}, async url =>
    new URL(url).hostname === host ? 'DIRECT' : 'PROXY byok:8888', noSettings);
  assert.equal(env.HTTPS_PROXY, 'http://byok:8888');
  assert.ok(env.NO_PROXY?.split(',').includes(host));
  const direct = await sidecarNetworkEnv({}, async () => 'DIRECT; PROXY ignored:8080', noSettings);
  assert.equal(direct.HTTPS_PROXY, undefined);
  assert.equal(direct.HTTP_PROXY, undefined);
});

test('extra CA handoff accepts only readable files, preserves spaces and never mutates the parent', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-extra-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private roots.pem');
  await writeFile(file, 'test');
  for (const input of [{}, { NODE_EXTRA_CA_CERTS: '' }, { NODE_EXTRA_CA_CERTS: dir },
    { NODE_EXTRA_CA_CERTS: file + '.missing' }, { OPENTV_EXTRA_CA_CERTS: dir },
    { OPENTV_EXTRA_CA_CERTS: file + '.missing' }, { OPENTV_EXTRA_CA_CERTS: '' }]) {
    const env = await sidecarNetworkEnv(input, undefined, noSettings);
    assert.equal(env.NODE_EXTRA_CA_CERTS, undefined);
    assert.equal(env.OPENTV_EXTRA_CA_CERTS, undefined);
  }
  const input = { OPENTV_EXTRA_CA_CERTS: file };
  const env = await sidecarNetworkEnv(input, undefined, noSettings);
  assert.deepEqual(input, { OPENTV_EXTRA_CA_CERTS: file });
  const dev = await sidecarNetworkEnv({ NODE_EXTRA_CA_CERTS: file }, undefined, noSettings);
  assert.equal(dev.NODE_EXTRA_CA_CERTS, file);
  assert.equal(env.NODE_EXTRA_CA_CERTS, file);
  assert.equal(env.OPENTV_EXTRA_CA_CERTS, file);
  assert.equal(env.NODE_USE_SYSTEM_CA, '1');
  const agent = buildExternalAgentEnv(env);
  assert.equal(agent.NODE_EXTRA_CA_CERTS, file);
  assert.equal(agent.OPENTV_EXTRA_CA_CERTS, undefined);
});

test('desktop extra CA installation restores the standard child variable on every platform', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-extra-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'company roots.pem');
  await writeFile(file, tls.rootCertificates[0]);
  const module = new URL('../server/desktop-extra-ca.ts', import.meta.url);
  await run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { installDesktopExtraCa } from '${module.href}';
    import * as tls from 'node:tls';
    const file = process.env.OPENTV_EXTRA_CA_CERTS;
    installDesktopExtraCa();
    assert.equal(process.env.OPENTV_EXTRA_CA_CERTS, undefined);
    assert.equal(process.env.NODE_EXTRA_CA_CERTS,
      typeof tls.setDefaultCACertificates === 'function' ? file : undefined);
  `], { env: { ...cleanEnv, OPENTV_DESKTOP_APP: '1', OPENTV_EXTRA_CA_CERTS: file }, timeout: 10000 });
});

test('opt-outs skip discovery and retain explicit proxy and extra roots', async () => {
  let probes = 0;
  const env = await sidecarNetworkEnv({
    OPENTV_NO_SYSTEM_PROXY: '1', OPENTV_NO_SYSTEM_CA: '1', NODE_USE_SYSTEM_CA: '1',
    https_proxy: 'http://manual:8080', OPENTV_EXTRA_CA_CERTS: import.meta.filename,
  }, async () => { probes++; return 'DIRECT'; }, async () => { probes++; return {}; });
  assert.equal(probes, 0);
  assert.equal(env.HTTPS_PROXY, 'http://manual:8080');
  assert.equal(env.NODE_USE_SYSTEM_CA, '0');
  assert.equal(env.NODE_EXTRA_CA_CERTS, import.meta.filename);
});

test('closing a CONNECT tunnel ends one compatible catalog fetch without replay', async t => {
  const proxy = http.createServer();
  const connections: string[] = [];
  proxy.on('connect', (req, socket) => {
    connections.push(req.url!);
    // Stop even a broken client after the first replay.
    if (connections.length === 1) socket.destroy();
    else socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  const address = await listen(t, proxy);
  const local = await listen(t, http.createServer((_req, res) => res.end('{"data":[{"id":"ok"}]}')));
  const module = new URL('../server/providers/store.ts', import.meta.url);
  const compatible = new URL('../server/providers/compatible.ts', import.meta.url);
  await run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { loadLocalEnvOnce } from '${module.href}';
    import { testCompatibleConnection } from '${compatible.href}';
    loadLocalEnvOnce();
    const local = await testCompatibleConnection({ baseUrl: 'http://${local}' });
    if (!local.ok || local.modelCount !== 1) throw Error('loopback must bypass the proxy');
    const result = await testCompatibleConnection({ baseUrl: 'https://api.example.invalid/v1' });
    if (result.ok) throw Error('expected connection failure');
  `], { timeout: 15000, env: {
    ...cleanEnv, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://' + address, NO_PROXY: '127.0.0.1',
  } });
  assert.deepEqual(connections, ['api.example.invalid:443']);
});

test('Node sends external fetch through the proxy while loopback and parent health stay direct', {
  skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'),
}, async t => {
  const connections: string[] = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connections.push(req.url!);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const address = await listen(t, proxy);
  const local = await listen(t, http.createServer((req, res) => {
    res.end(req.url === '/api/health?media=0' ? JSON.stringify({ ok: true, pid: 123 }) : 'local');
  }));
  const env = await sidecarNetworkEnv(cleanEnv, async () => 'DIRECT', async () => ({
    HTTP_PROXY: 'http://' + address, HTTPS_PROXY: 'http://' + address, NO_PROXY: new URL(endpoints.api).hostname,
  }));
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
    await fetch('https://proxy-check.invalid/').catch(() => {});
    console.log(await (await fetch('http://${local}')).text());
  `], { env, timeout: 10000 });
  assert.equal(stdout.trim(), 'local');
  const module = new URL('../desktop/src/sidecar-network.ts', import.meta.url);
  const health = await run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { checkServerHealth } from '${module.href}';
    const origin = 'http://${local}';
    console.log(await checkServerHealth(origin), await checkServerHealth(origin, 123), await checkServerHealth(origin, 456));
  `], { env: { ...env, NO_PROXY: '', no_proxy: '' }, timeout: 10000 });
  assert.equal(health.stdout.trim(), 'true true false');
  assert.deepEqual(connections, ['proxy-check.invalid:443']);
});

test('desktop startup adds an extra PEM to the default roots after Electron strips the Node variable', {
  skip: process.platform !== 'linux' || !process.allowedNodeEnvironmentFlags.has('--use-system-ca') ||
    typeof tls.setDefaultCACertificates !== 'function',
}, async t => {
  const { cwd, root, system } = await localCertificates(t);
  const local = await listen(t, https.createServer({
    key: await readFile(path.join(cwd, 'server.key')), cert: await readFile(path.join(cwd, 'server.pem')),
  }, (_req, res) => res.end('trusted')));
  const module = new URL('../server/desktop-extra-ca.ts', import.meta.url);
  for (const [systemFile, extra, disabled, expected] of [
    [root, undefined, '0', 'trusted'],
    [root, undefined, '1', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
    [system, root, '0', 'trusted'],
    [system, root, '1', 'trusted'],
    [system, undefined, '0', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
  ] as const) {
    const env = await sidecarNetworkEnv({
      ...cleanEnv, OPENTV_DESKTOP_APP: '1', SSL_CERT_FILE: systemFile, OPENTV_NO_SYSTEM_CA: disabled,
      OPENTV_EXTRA_CA_CERTS: extra,
    }, undefined, noSettings);
    // Simulate Electron's NodeOptions fuse before Node initializes TLS.
    delete env.NODE_EXTRA_CA_CERTS;
    const { stdout } = await run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import { installDesktopExtraCa } from '${module.href}';
      import assert from 'node:assert/strict';
      import { getCACertificates } from 'node:tls';
      import { X509Certificate } from 'node:crypto';
      const fingerprints = () => getCACertificates('default').map(cert => new X509Certificate(cert).fingerprint256);
      const defaults = fingerprints();
      const file = process.env.OPENTV_EXTRA_CA_CERTS;
      installDesktopExtraCa();
      assert.equal(process.env.NODE_EXTRA_CA_CERTS, file);
      assert.equal(process.env.OPENTV_EXTRA_CA_CERTS, undefined);
      const roots = new Set(fingerprints());
      assert.ok(defaults.every(cert => roots.has(cert)));
      try { console.log(await (await fetch('https://${local}')).text()); }
      catch (error) { console.log(error.cause.code); }
    `], { env, timeout: 10000 });
    assert.equal(stdout.trim(), expected);
  }
});

test('compatible catalogs respect desktop extra and system CAs both directly and through CONNECT', {
  skip: process.platform !== 'linux' || !process.allowedNodeEnvironmentFlags.has('--use-system-ca') ||
    typeof tls.setDefaultCACertificates !== 'function',
}, async t => {
  const { cwd, root, system } = await localCertificates(t);
  const hits: string[] = [];
  const local = await listen(t, https.createServer({
    key: await readFile(path.join(cwd, 'server.key')), cert: await readFile(path.join(cwd, 'server.pem')),
  }, (req, res) => {
    hits.push(req.headers.host + req.url!);
    res.end(JSON.stringify({ data: [{ id: 'trusted' }] }));
  }));
  const tunnels: string[] = [];
  const proxy = await listen(t, tunnelProxy(Number(local.split(':')[1]), tunnels));
  const ca = new URL('../server/desktop-extra-ca.ts', import.meta.url);
  const store = new URL('../server/providers/store.ts', import.meta.url);
  const compatible = new URL('../server/providers/compatible.ts', import.meta.url);
  for (const [systemFile, extra, disabled, trusted] of [
    [system, undefined, '0', false],
    [system, root, '0', true],
    [root, undefined, '0', true],
    [root, system, '0', true],
    [root, undefined, '1', false],
    [system, root, '1', true],
  ] as const) {
    const env = await sidecarNetworkEnv({
      ...cleanEnv, OPENTV_DESKTOP_APP: '1', SSL_CERT_FILE: systemFile, OPENTV_NO_SYSTEM_CA: disabled,
      OPENTV_EXTRA_CA_CERTS: extra, HTTPS_PROXY: 'http://' + proxy,
    }, undefined, noSettings);
    delete env.NODE_EXTRA_CA_CERTS; // Electron strips this before the sidecar starts.
    await run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { installDesktopExtraCa } from '${ca.href}';
      import { loadLocalEnvOnce } from '${store.href}';
      import { listCompatibleModels } from '${compatible.href}';
      installDesktopExtraCa();
      loadLocalEnvOnce();
      for (const host of ['${local}', 'api.example.invalid']) {
        let error;
        const models = await listCompatibleModels({
          providerId: host, baseUrl: 'https://' + host + '/v1', onCatalogFailure: e => { error = e; },
        });
        if (${trusted}) assert.equal(models[0]?.id, 'trusted');
        else assert.equal(error?.cause?.code, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
      }
    `], { env, timeout: 15000 });
    assert.deepEqual(tunnels.splice(0), ['api.example.invalid:443']);
    assert.deepEqual(hits.splice(0), trusted ? [local + '/v1/models', 'api.example.invalid/v1/models'] : []);
  }
});

test('stalled PAC cannot block readiness and the same sidecar follows proxy changes', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv 代理 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hits: string[] = [];
  const proxy = async (name: string) => {
    const server = http.createServer((_req, res) => { hits.push(name); res.end(name); });
    server.on('connect', (_req, socket) => {
      hits.push(name);
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    });
    return listen(t, server);
  };
  const first = await proxy('first');
  const second = await proxy('second');
  await mkdir(path.join(root, 'server'));
  const module = new URL('../server/desktop-proxy.ts', import.meta.url);
  await writeFile(path.join(root, 'server', 'index.mjs'), `
    import http from 'node:http';
    const { HOST, PORT } = process.env;
    const ready = (await import('${module.href}')).installDesktopNetwork(process);
    let waiting = false;
    const server = http.createServer(async (req, res) => {
      if (req.url === '/probe') {
        waiting = true;
        await ready;
        waiting = false;
        await fetch('https://proxy-check.invalid/').catch(() => {});
        await new Promise(resolve => http.get('http://proxy-check.invalid/', response => {
          response.resume();
          response.on('end', resolve);
        }).on('error', resolve));
      }
      // This fixture restarts on the same port. Do not reuse a socket from the previous child.
      res.setHeader('Connection', 'close');
      res.end(JSON.stringify({ ok: true, pid: process.pid, proxy: process.env.HTTPS_PROXY,
        waiting, lower: process.env.https_proxy, bypass: process.env.NO_PROXY }));
    }).listen(+PORT, HOST, () => process.send({ type: 'opentv:ready', url: 'http://' + HOST + ':' + server.address().port }));
    process.on('message', msg => { if (msg === 'opentv:shutdown') process.exit(0); });
  `);
  isolateNetwork(t);
  const pending = Promise.withResolvers<string>();
  let route = pending.promise;
  const manager = new DesktopSidecarManager({
    appRoot: root, projectsDir: root, preferredPort: 0, packaged: true, proxyOptions: { readSystem: noSettings },
    resolveProxy: () => route,
  });
  t.after(() => manager.stop());
  const { apiOrigin } = await manager.start(AbortSignal.timeout(1500));
  const status = async (suffix = '') => (await fetch(apiOrigin + '/' + suffix)).json();
  const initial = await status();
  assert.equal(initial.proxy, undefined);
  const firstRequest = status('probe');
  for (let i = 0; i < 50 && !(await status()).waiting; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await status()).waiting, true, 'first outbound request must wait for PAC');
  pending.resolve('PROXY ' + first);
  assert.equal((await firstRequest).proxy, 'http://' + first);
  const waitProxy = async (proxy?: string) => {
    for (let i = 0; i < 100; i++) {
      const state = await status();
      if (state.proxy === proxy) {
        assert.equal(state.lower, proxy);
        assert.equal(state.pid, initial.pid);
        assert.ok(state.bypass.split(',').includes('internal.test'));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('stale proxy');
  };
  await waitProxy('http://' + first);
  route = Promise.resolve('PROXY ' + second);
  manager.refreshProxy();
  await waitProxy('http://' + second);
  await status('probe');
  route = Promise.resolve('DIRECT');
  manager.refreshProxy();
  await waitProxy();
  await status('probe');
  assert.deepEqual(hits, ['first', 'first', 'second', 'second']);
  assert.equal(await manager.healthy(), true);

  // Restart with an immediate PAC answer. Clearing it must restore direct
  // agents even though the child inherited a proxy at spawn.
  await manager.stop();
  route = Promise.resolve('PROXY ' + first);
  const restarted = await manager.start();
  const probe = () => fetch(restarted.apiOrigin + '/probe').then(response => response.json());
  assert.equal((await probe()).proxy, 'http://' + first);
  route = Promise.resolve('DIRECT');
  manager.refreshProxy();
  for (let i = 0; i < 100; i++) {
    if (!(await (await fetch(restarted.apiOrigin)).json()).proxy) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await probe()).proxy, undefined);
  assert.deepEqual(hits, ['first', 'first', 'second', 'second', 'first', 'first']);
});

for (const override of [false, true]) {
  test('native startup keeps fixed proxies on ' + (override ? 'an unknown Node override' : 'a legacy Node runtime'), async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-static-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'server'));
    await writeFile(path.join(root, 'server', 'index.mjs'), `
      import http from 'node:http';
      const { HOST, PORT, NODE_USE_ENV_PROXY, HTTP_PROXY, HTTPS_PROXY } = process.env;
      const server = http.createServer((req, res) => res.end(JSON.stringify({ NODE_USE_ENV_PROXY, HTTP_PROXY, HTTPS_PROXY })))
        .listen(+PORT, HOST, () => process.send({ type: 'opentv:ready', url: 'http://' + HOST + ':' + server.address().port }));
      process.on('message', msg => { if (msg === 'opentv:shutdown') process.exit(0); });
    `);
    if (!override) {
      const property = Object.getOwnPropertyDescriptor(http, 'setGlobalProxyFromEnv');
      if (property) {
        Reflect.deleteProperty(http, 'setGlobalProxyFromEnv');
        t.after(() => { Object.defineProperty(http, 'setGlobalProxyFromEnv', property); });
      }
    }
    isolateNetwork(t, { HTTPS_PROXY: 'http://proxy.invalid:8080', OPENTV_NODE_BINARY: override ? process.execPath : undefined });
    const manager = new DesktopSidecarManager({
      appRoot: root, projectsDir: root, preferredPort: 0, packaged: true, proxyOptions: { readSystem: noSettings },
      resolveProxy: async () => {
        await new Promise(resolve => setTimeout(resolve, 150));
        return 'PROXY delayed.invalid:8080';
      },
    });
    t.after(() => manager.stop());
    const { apiOrigin } = await manager.start();
    assert.deepEqual(await (await fetch(apiOrigin)).json(), {
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://delayed.invalid:8080', HTTPS_PROXY: 'http://proxy.invalid:8080',
    });
  });
}

test('a confirmed API bypass survives a failed provider lookup after a proxy change', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let direct = false;
  const network = prepareNetwork({}, async url => {
    if (!direct) return 'PROXY provider.invalid:8080';
    if (url.includes('api.openai.com')) throw new Error('temporary lookup failure');
    return 'DIRECT';
  }, { readSystem: noSettings });
  const first = Promise.withResolvers<void>();
  let snapshot: NodeJS.ProcessEnv = {};
  network.connect(value => {
    snapshot = value;
    first.resolve();
  });
  await first.promise;
  direct = true;
  await network.refresh();
  assert.ok(snapshot.NO_PROXY?.split(',').includes(new URL(endpoints.api).hostname));
  assert.equal(snapshot.HTTPS_PROXY, 'http://provider.invalid:8080');
  assert.equal(snapshot.HTTP_PROXY, 'http://provider.invalid:8080');
});

test('a failed split PAC comparison retains the last working provider route', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let fail = false;
  const network = prepareNetwork({}, async url => {
    if (!url.includes('api.openai.com')) return 'DIRECT';
    if (fail && url.startsWith('https:')) throw new Error('temporary lookup failure');
    return 'PROXY provider.invalid:8080';
  }, { readSystem: noSettings });
  const received: Array<string | undefined> = [];
  const first = Promise.withResolvers<void>();
  network.connect(value => {
    received.push(value.HTTPS_PROXY);
    first.resolve();
  });
  await first.promise;
  fail = true;
  await network.refresh();
  assert.deepEqual(received, ['http://provider.invalid:8080']);
});

test('overlapping PAC lookups keep the newest successful result', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let route = async () => 'PROXY first.invalid:8080';
  const network = prepareNetwork({}, () => route(), { readSystem: noSettings });
  const first = Promise.withResolvers<void>();
  const received: Array<string | undefined> = [];
  network.connect(value => {
    received.push(value.HTTPS_PROXY);
    first.resolve();
  });
  await first.promise;
  for (const newerSucceeds of [false, true]) {
    const pending = Promise.withResolvers<string>();
    route = () => pending.promise;
    const earlier = network.refresh();
    route = async () => {
      if (!newerSucceeds) throw new Error('temporary failure');
      return 'PROXY newest.invalid:8080';
    };
    await network.refresh();
    pending.resolve('PROXY earlier.invalid:8080');
    await earlier;
  }
  assert.deepEqual(received, ['http://first.invalid:8080', 'http://earlier.invalid:8080', 'http://newest.invalid:8080']);
});

test('PAC deadline starts at Chromium readiness and a timeout retries before releasing outbound work', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  const ready = Promise.withResolvers<void>();
  let queries = 0;
  let reads = 0;
  const network = prepareNetwork({}, async () => {
    if (++queries <= 2) return new Promise<string>(() => {});
    return 'PROXY retry.invalid:8282';
  }, {
    ready: ready.promise, timeoutMs: 20,
    readSystem: async () => { reads++; return { HTTP_PROXY: 'http://fixed.invalid:80' }; },
  });
  const snapshot = network.snapshot(await network.startup);
  assert.equal(snapshot.HTTP_PROXY, 'http://fixed.invalid');
  assert.equal(snapshot.OPENTV_PROXY_PENDING, '1');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(queries, 0);
  assert.equal(reads, 1);
  const delivered = Promise.withResolvers<NodeJS.ProcessEnv>();
  network.connect(delivered.resolve);
  ready.resolve();
  assert.equal((await delivered.promise).HTTPS_PROXY, 'http://retry.invalid:8282');
  assert.equal(queries, 4);
});

test('an explicit PAC timeout releases the static route and a direct launch needs no IPC wait', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  const network = prepareNetwork({}, () => new Promise(() => {}), {
    readSystem: async () => ({ HTTPS_PROXY: 'http://fixed.invalid:8080' }), timeoutMs: 10,
  });
  const fallback = Promise.withResolvers<NodeJS.ProcessEnv>();
  network.connect(fallback.resolve);
  assert.equal((await fallback.promise).HTTPS_PROXY, 'http://fixed.invalid:8080');
  for (const resolve of [undefined, async () => 'DIRECT']) {
    const direct = prepareNetwork({}, resolve, { readSystem: noSettings });
    const base = await direct.startup;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(direct.snapshot(base).OPENTV_PROXY_PENDING, undefined);
  }
});

test('proxy installation errors roll back the last working route without leaking details', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async t => {
  const env: NodeJS.ProcessEnv = { OPENTV_DESKTOP_APP: '1', NODE_USE_ENV_PROXY: '1', OPENTV_PROXY_PENDING: '1' };
  const parent = Object.assign(new EventEmitter(), { connected: true, env });
  const warnings = t.mock.method(console, 'warn', () => {});
  let active: string | undefined;
  const api = http as typeof http & { setGlobalProxyFromEnv: (value: NodeJS.ProcessEnv) => () => void };
  t.mock.method(api, 'setGlobalProxyFromEnv', (value: NodeJS.ProcessEnv) => {
    if (value.HTTPS_PROXY?.includes('broken')) throw new Error('private proxy details');
    active = value.HTTPS_PROXY;
    return () => { active = undefined; };
  });
  const ready = installDesktopNetwork(parent as unknown as NodeJS.Process);
  const update = (host: string) => parent.emit('message', {
    type: 'opentv:proxy', HTTPS_PROXY: 'http://' + host, NO_PROXY: 'localhost',
  });
  update('working');
  await ready;
  update('broken');
  assert.equal(active, 'http://working');
  assert.equal(env.HTTPS_PROXY, active);
  assert.equal(warnings.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls[0].arguments), /private|broken/);
  update('next');
  assert.equal(active, 'http://next');
});

test('a proxy IPC disconnect is reported without exposing the route or throwing', async t => {
  const { sendProxy } = await import('../desktop/src/sidecar-proxy.ts');
  const warnings = t.mock.method(console, 'warn', () => {});
  sendProxy({ send() { throw new Error('sensitive'); } }, { HTTPS_PROXY: 'http://private' });
  assert.equal(warnings.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls[0].arguments), /private|sensitive/);
});

test('startup retries only unfinished PAC decisions and preserves a successful HTTPS route', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  const calls: string[] = [];
  const network = prepareNetwork({}, async url => {
    const tls = url.startsWith('https:');
    calls.push(tls ? 'https' : 'http');
    if (calls.filter(protocol => protocol === 'https').length > 1 || (!tls && calls.length === 1)) {
      return new Promise<string>(() => {});
    }
    return tls ? 'PROXY secure.invalid:8443' : 'PROXY plain.invalid:8080';
  }, { timeoutMs: 20, readSystem: noSettings });
  const delivered = Promise.withResolvers<NodeJS.ProcessEnv>();
  network.connect(delivered.resolve);
  const result = await delivered.promise;
  assert.equal(result.HTTPS_PROXY, 'http://secure.invalid:8443');
  assert.equal(result.HTTP_PROXY, 'http://plain.invalid:8080');
  assert.deepEqual(calls, ['http', 'https', 'http']);
});

test('a failed HTTP refresh cannot prevent HTTPS from switching and vice versa', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let phase = 0;
  const network = prepareNetwork({}, async url => {
    if (phase === 0) return 'PROXY old.invalid:8000';
    if (url.startsWith('https:') === (phase === 1)) return 'PROXY new.invalid:800' + phase;
    throw new Error('other protocol is unavailable');
  }, { readSystem: noSettings });
  const first = Promise.withResolvers<void>();
  const received: string[][] = [];
  network.connect(value => {
    received.push([value.HTTP_PROXY!, value.HTTPS_PROXY!]);
    first.resolve();
  });
  await first.promise;
  phase++;
  await network.refresh();
  phase++;
  await network.refresh();
  assert.deepEqual(received, [
    ['http://old.invalid:8000', 'http://old.invalid:8000'],
    ['http://old.invalid:8000', 'http://new.invalid:8001'],
    ['http://new.invalid:8002', 'http://new.invalid:8001'],
  ]);
});

test('a lost proxy handshake eventually releases startup and still accepts late replies', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const env: NodeJS.ProcessEnv = { OPENTV_DESKTOP_APP: '1', NODE_USE_ENV_PROXY: '0', OPENTV_PROXY_PENDING: '1' };
  let sends = 0;
  const parent = Object.assign(new EventEmitter(), { connected: true, env, send() { sends++; } });
  const warnings = t.mock.method(console, 'warn', () => {});
  const ready = installDesktopNetwork(parent as unknown as NodeJS.Process);
  let released = false;
  void ready!.then(() => { released = true; });
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(released, false);
  assert.ok(sends > 1);
  t.mock.timers.tick(30000);
  await Promise.resolve();
  assert.equal(released, true);
  assert.equal(warnings.mock.callCount(), 1);
  parent.emit('message', { type: 'opentv:proxy', NO_PROXY: 'localhost', HTTPS_PROXY: 'http://late.invalid' });
  assert.equal(env.HTTPS_PROXY, 'http://late.invalid');
});

test('a later refresh resends a snapshot lost during delivery or agent installation', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let route = 'DIRECT';
  const network = prepareNetwork({}, async () => route, { readSystem: noSettings });
  const first = Promise.withResolvers<void>();
  let attempts = 0;
  network.connect(value => {
    if (value.HTTPS_PROXY) attempts++;
    else first.resolve();
  });
  await first.promise;
  route = 'PROXY retry.invalid:8080';
  await network.refresh();
  await network.refresh();
  assert.equal(attempts, 2);
});

test('a partial PAC refresh retains the effective static fallback after a failed OS read', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let initial = true;
  const network = prepareNetwork({}, async url => {
    if (url.startsWith('https:')) throw new Error('HTTPS PAC unavailable');
    return initial ? 'DIRECT' : 'PROXY plain.invalid:8080';
  }, { readSystem: async () => initial ? { HTTPS_PROXY: 'http://secure.invalid:8443' } : {} });
  const ready = Promise.withResolvers<void>();
  const received: Array<string | undefined> = [];
  network.connect(snapshot => {
    received.push(snapshot.HTTPS_PROXY);
    ready.resolve();
  });
  await ready.promise;
  initial = false;
  await network.refresh();
  assert.deepEqual(received, ['http://secure.invalid:8443', 'http://secure.invalid:8443']);
});

test('an overlapping partial refresh before initial PAC preserves the newer proxy and exceptions', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  const pending = Promise.withResolvers<string>();
  let initial = true;
  const network = prepareNetwork({}, async url => {
    if (initial) return pending.promise;
    if (url.startsWith('http:')) throw new Error('HTTP PAC unavailable');
    return 'PROXY newer.invalid:8443';
  }, { readSystem: async () => initial ? { NO_PROXY: 'internal.old' } : { NO_PROXY: 'internal.new' } });
  const ready = Promise.withResolvers<NodeJS.ProcessEnv>();
  network.connect(ready.resolve);
  await network.startup;
  initial = false;
  await network.refresh();
  pending.resolve('PROXY initial.invalid:8080');
  const snapshot = await ready.promise;
  assert.equal(snapshot.HTTP_PROXY, 'http://initial.invalid:8080');
  assert.equal(snapshot.HTTPS_PROXY, 'http://newer.invalid:8443');
  assert.ok(snapshot.NO_PROXY?.split(',').includes('internal.new'));
});

test('a failed OS read retains bypass rules and an explicitly empty list clears them', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let settings: NodeJS.ProcessEnv = { NO_PROXY: 'internal.test' };
  const network = prepareNetwork({}, async () => 'PROXY proxy.invalid:8080', { readSystem: async () => settings });
  const ready = Promise.withResolvers<void>();
  const bypass: boolean[] = [];
  network.connect(snapshot => {
    bypass.push(snapshot.NO_PROXY!.split(',').includes('internal.test'));
    ready.resolve();
  });
  await ready.promise;
  settings = {};
  await network.refresh();
  settings = { NO_PROXY: '' };
  await network.refresh();
  assert.deepEqual(bypass, [true, true, false]);
});

test('OS bypass changes still apply when both PAC probes fail', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let bypass = 'old.internal';
  const network = prepareNetwork({}, async () => {
    if (bypass !== 'old.internal') throw new Error('PAC unavailable');
    return 'PROXY working.invalid:8080';
  }, { readSystem: async () => ({ NO_PROXY: bypass }) });
  const ready = Promise.withResolvers<void>();
  let latest: NodeJS.ProcessEnv = {};
  network.connect(snapshot => {
    latest = snapshot;
    ready.resolve();
  });
  await ready.promise;
  for (bypass of ['new.internal', '']) {
    await network.refresh();
    assert.equal(latest.HTTPS_PROXY, 'http://working.invalid:8080');
    assert.equal(latest.HTTP_PROXY, 'http://working.invalid:8080');
    const rules = latest.NO_PROXY!.split(',');
    assert.ok(!rules.includes('old.internal'));
    assert.equal(rules.includes('new.internal'), !!bypass);
  }
});

test('unsupported PAC entries on refresh do not imply DIRECT', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  let route = 'PROXY working.invalid:8080';
  const network = prepareNetwork({}, async () => route, { readSystem: noSettings });
  const ready = Promise.withResolvers<void>();
  const received: NodeJS.ProcessEnv[] = [];
  network.connect(snapshot => {
    received.push(snapshot);
    ready.resolve();
  });
  await ready.promise;
  route = 'SOCKS5 unsupported.invalid:1080; PROXY broken.invalid:99999';
  await network.refresh();
  assert.equal(received.at(-1)?.HTTPS_PROXY, 'http://working.invalid:8080');
  assert.ok(!received.at(-1)?.NO_PROXY?.split(',').includes(new URL(endpoints.api).hostname));
  route += '; DIRECT';
  await network.refresh();
  assert.equal(received.at(-1)?.HTTPS_PROXY, undefined);
  assert.ok(received.at(-1)?.NO_PROXY?.split(',').includes(new URL(endpoints.api).hostname));
});

test('BYOK catalog transport follows desktop IPC from a fixed proxy to PAC and back to DIRECT', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async t => {
  const hits: string[] = [];
  const proxy = (name: string) => {
    const server = http.createServer();
    server.on('connect', (_request, socket) => {
      hits.push(name);
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    });
    return listen(t, server);
  };
  const first = 'http://' + await proxy('fixed');
  const second = 'http://' + await proxy('pac');
  const network = new URL('../server/desktop-proxy.ts', import.meta.url);
  const compatible = new URL('../server/providers/compatible.ts', import.meta.url);
  await run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { installDesktopNetwork } from '${network.href}';
    import { configureCompatibleProxy, testCompatibleConnection } from '${compatible.href}';
    const env = process.env;
    const parent = Object.assign(new EventEmitter(), { env, platform: process.platform, connected: true });
    installDesktopNetwork(parent);
    configureCompatibleProxy(env);
    const routes = [];
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      routes.push(!!init.dispatcher);
      if (!init.dispatcher) return Promise.reject(new Error('DIRECT'));
      return fetch(url, init);
    };
    const probe = () => testCompatibleConnection({ baseUrl: 'https://catalog.example.invalid/v1' });
    const refresh = HTTPS_PROXY => parent.emit('message', { type: 'opentv:proxy', HTTPS_PROXY, NO_PROXY: 'localhost' });
    await probe();
    refresh('${second}');
    await probe();
    refresh(undefined);
    await probe();
    assert.deepEqual(routes, [true, true, false]);
  `], { env: {
    ...cleanEnv, OPENTV_DESKTOP_APP: '1', OPENTV_INSTALL_ENV_PROXY: '1',
    HTTPS_PROXY: first, NO_PROXY: 'localhost',
  }, timeout: 15000 });
  assert.deepEqual(hits, ['fixed', 'pac']);
});

test('a fixed proxy fallback follows system changes during a persistent PAC outage', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  const fixed = (host: string) => ({ NO_PROXY: '', HTTP_PROXY: 'http://' + host, HTTPS_PROXY: 'http://' + host });
  let settings: NodeJS.ProcessEnv = fixed('first.invalid:8080');
  const network = prepareNetwork({}, async () => { throw new Error('PAC offline'); }, {
    readSystem: async () => settings,
  });
  const first = Promise.withResolvers<void>();
  let latest: NodeJS.ProcessEnv = {};
  network.connect(snapshot => {
    latest = snapshot;
    first.resolve();
  });
  await first.promise;
  assert.equal(latest.HTTPS_PROXY, settings.HTTPS_PROXY);
  settings = fixed('second.invalid:8888');
  await network.refresh();
  assert.equal(latest.HTTPS_PROXY, settings.HTTPS_PROXY);
  assert.equal(latest.HTTP_PROXY, settings.HTTP_PROXY);
  settings = {};
  await network.refresh();
  assert.equal(latest.HTTPS_PROXY, 'http://second.invalid:8888');
  settings = { NO_PROXY: '' };
  await network.refresh();
  assert.equal(latest.HTTP_PROXY, undefined);
  assert.equal(latest.HTTPS_PROXY, undefined);
});

test('a failed focus comparison cannot release startup before the provider PAC answer', {
  skip: !('setGlobalProxyFromEnv' in http),
}, async () => {
  const queried = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<string>();
  let focusing = false;
  const network = prepareNetwork({}, async url => {
    if (!url.includes('api.openai.com')) return 'DIRECT';
    if (focusing) throw new Error('comparison unavailable');
    queried.resolve();
    return provider.promise;
  }, { readSystem: noSettings });
  const ready = Promise.withResolvers<void>();
  const routes: Array<string | undefined> = [];
  network.connect(env => {
    routes.push(env.HTTPS_PROXY);
    ready.resolve();
  });
  await queried.promise;
  focusing = true;
  await network.refresh();
  assert.deepEqual(routes, []);
  provider.resolve('PROXY provider.invalid:8080');
  await ready.promise;
  assert.deepEqual(routes, ['http://provider.invalid:8080']);
});
