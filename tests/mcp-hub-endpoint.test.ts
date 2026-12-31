import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { lookup, parseConfig } from '../server/agent-models/engine/patch.ts';
import { bootstrapDetectedMcpHosts, setupMcpHost } from '../server/mcp/hosts.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import { cleanupServerHome, createServer } from './fixtures/server.ts';

const MOCK_TOOLS = [
  'opentv_list_projects',
  'opentv_get_canvas',
  'opentv_add_node',
  'opentv_connect_nodes',
  'opentv_batch_build_workflow',
  'opentv_stitch_video',
  ...Array.from({ length: 12 }, (_, index) => `opentv_tool_${index}`),
].map(name => ({ name }));

async function startCustomMcpServer(port = 0) {
  const seenAuthHeaders: Array<string | undefined> = [];
  let initializeCalls = 0;
  const server: Server = createHttpServer((req, res) => {
    seenAuthHeaders.push(req.headers.authorization);
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string };
      if (message.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      if (message.method === 'initialize') {
        initializeCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'custom-session' });
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: message.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'custom-mcp', version: '1.0.0' } },
        }));
        return;
      }
      if (message.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: MOCK_TOOLS } }));
        return;
      }
      if (message.method === 'resources/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { resources: [] } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: message.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ totalCount: 0 }) }] },
      }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  };
  return { endpoint, port: address.port, close, get initializeCalls() { return initializeCalls; }, seenAuthHeaders };
}

function applyIsolatedEnv(t: TestContext, env: NodeJS.ProcessEnv) {
  const runtime = rawProcessEnv();
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, runtime[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete runtime[key];
    else runtime[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete runtime[key];
      else runtime[key] = value;
    }
  });
}

async function createHubFixture(t: TestContext, extraEnv: NodeJS.ProcessEnv = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mcp-hub-endpoint-')));
  const trackClose = cleanupServerHome(t, root, 8);
  t.mock.method(os, 'homedir', () => root);
  const opentvHome = path.join(root, '.opentv');
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(opentvHome, 'config.json');
  const runtimeStatePath = path.join(opentvHome, 'runtime.json');
  await mkdir(opentvHome, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(configPath, JSON.stringify({ settings: { telemetryEnabled: false } }));

  const env: NodeJS.ProcessEnv = {
    HOME: root, USERPROFILE: root, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: path.join(root, '.claude'),
    OPENTV_HOME: opentvHome, OPENTV_CONFIG_PATH: configPath, OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off', OPENTV_AUTO_CONNECT_MCP: '0',
    OPENTV_DESKTOP_APP: undefined, OPENTV_DESKTOP_PACKAGED: undefined,
    OPENTV_DEV_MODE: undefined, OPENTV_PUBLIC_ORIGIN: undefined,
    ...extraEnv,
  };
  applyIsolatedEnv(t, env);

  const cursorDir = path.join(root, '.cursor');
  const codexDir = path.join(root, '.codex');
  await mkdir(cursorDir, { recursive: true });
  await mkdir(codexDir, { recursive: true });
  const cursorConfig = path.join(cursorDir, 'mcp.json');
  const codexConfig = path.join(codexDir, 'config.toml');
  await writeFile(cursorConfig, JSON.stringify({
    customSetting: 'preserve-cursor',
    mcpServers: { otherTool: { url: 'http://127.0.0.1:9999/mcp' } },
  }, null, 2));
  await writeFile(
    codexConfig,
    'model = "keep-codex-model"\n\n[mcp_servers.other_tool]\nurl = "http://127.0.0.1:8888/mcp"\n',
  );

  const statePath = path.join(opentvHome, 'install-state.json');
  const readInstallState = async () => JSON.parse(await readFile(statePath, 'utf8'));
  return {
    root, opentvHome, projectsDir, configPath, runtimeStatePath,
    cursorConfig, codexConfig, statePath, env, trackClose, readInstallState,
  };
}

async function postSetup(baseUrl: string, body: Record<string, unknown>, token?: string) {
  const response = await fetch(`${baseUrl}/api/mcp/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-OpenTV-Token': token } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, payload: await response.json() };
}

async function getMcpConfig(baseUrl: string, token?: string) {
  const response = await fetch(`${baseUrl}/api/mcp/config`, {
    headers: token ? { 'X-OpenTV-Token': token } : undefined,
  });
  assert.equal(response.status, 200);
  return await response.json();
}

test('MCP Hub Repair and Prepare Launcher preserve chosen HTTP endpoints, update Hub status and WorkBuddy preview, and let automatic clients follow Studio', async t => {
  const fixture = await createHubFixture(t);
  const custom = await startCustomMcpServer();
  fixture.trackClose(() => custom.close());

  const hostOptions = { home: fixture.opentvHome, projectsDir: fixture.projectsDir, env: fixture.env, installSkills: false };
  await setupMcpHost({ ...hostOptions, host: 'workbuddy', transport: 'http', endpoint: custom.endpoint });
  await setupMcpHost({ ...hostOptions, host: 'cursor', transport: 'http', endpoint: custom.endpoint });

  const startStudio = async () => {
    const studio = await createServer({
      configPath: fixture.configPath, projectsDir: fixture.projectsDir,
      runtimeStatePath: fixture.runtimeStatePath, enableWatcher: false, writeRuntimeState: false,
    });
    const bound = await studio.listen(0, '127.0.0.1');
    return { studio, url: bound.url, mcpEndpoint: `${bound.url}/mcp` };
  };

  const studio1 = await startStudio();
  let studio1Closed = false;
  const closeStudio1 = async () => { if (!studio1Closed) { studio1Closed = true; await studio1.studio.close(); } };
  fixture.trackClose(closeStudio1);
  assert.notEqual(studio1.mcpEndpoint, custom.endpoint);

  // Automatic HTTP client configured through Studio Hub.
  const autoSetup1 = await postSetup(studio1.url, { host: 'codex', transport: 'http', installSkills: false, verify: true });
  assert.equal(autoSetup1.status, 200);
  assert.equal(autoSetup1.payload.setup.endpoint, studio1.mcpEndpoint);
  assert.equal(autoSetup1.payload.verification?.ok, true);
  assert.equal(autoSetup1.payload.verification?.target, studio1.mcpEndpoint);

  // Repair Cursor and Prepare Launcher on WorkBuddy and Cursor (both launcherOnly false and true).
  const callsBefore = custom.initializeCalls;
  for (const body of [
    { host: 'cursor', transport: 'http', installSkills: false, verify: true },
    { host: 'workbuddy', transport: 'http', installSkills: false, verify: true },
    { host: 'workbuddy', transport: 'http', launcherOnly: true, installSkills: false, verify: true },
    { host: 'cursor', transport: 'http', launcherOnly: true, installSkills: false, verify: true },
  ]) {
    const res = await postSetup(studio1.url, body);
    assert.equal(res.status, 200);
    assert.equal(res.payload.setup.transport, 'http');
    assert.equal(res.payload.setup.endpoint, custom.endpoint);
    assert.equal(res.payload.verification?.ok, true);
    assert.equal(res.payload.verification?.target, custom.endpoint);
  }
  assert.equal(custom.initializeCalls, callsBefore + 4);

  // Hub status clears outdated for Cursor and offers the verified custom destination for WorkBuddy copy/preview.
  const hubConfig1 = await getMcpConfig(studio1.url);
  assert.equal(hubConfig1.endpoint, studio1.mcpEndpoint);
  const cursorClient1 = hubConfig1.clients.find((c: { hostId: string }) => c.hostId === 'cursor');
  const workbuddyClient1 = hubConfig1.clients.find((c: { hostId: string }) => c.hostId === 'workbuddy');
  const codexClient1 = hubConfig1.clients.find((c: { hostId: string }) => c.hostId === 'codex');
  assert.equal(cursorClient1.connection.status, 'connected');
  assert.equal(cursorClient1.httpEndpoint, custom.endpoint);
  assert.equal(workbuddyClient1.connection.status, 'handoff_ready');
  assert.equal(workbuddyClient1.httpEndpoint, custom.endpoint);
  assert.deepEqual(JSON.parse(workbuddyClient1.httpConfigText).mcpServers.opentv, { type: 'http', url: custom.endpoint });
  assert.ok(workbuddyClient1.httpSetupCommand.includes(custom.endpoint));
  assert.equal(codexClient1.connection.status, 'connected');
  assert.equal(codexClient1.httpEndpoint, undefined);

  const state1 = await fixture.readInstallState();
  assert.equal(state1.hosts.cursor.chosenEndpoint, true);
  assert.equal(state1.hosts.workbuddy.chosenEndpoint, true);
  assert.equal(state1.hosts.codex.chosenEndpoint, undefined);
  assert.notEqual(state1.hosts.codex.desktopEndpoint, 'custom');

  // Restart Studio on a different port.
  await closeStudio1();
  const studio2 = await startStudio();
  let studio2Closed = false;
  const closeStudio2 = async () => { if (!studio2Closed) { studio2Closed = true; await studio2.studio.close(); } };
  fixture.trackClose(closeStudio2);
  assert.notEqual(studio2.mcpEndpoint, studio1.mcpEndpoint);

  // Automatic client follows Studio's new port while keeping unrelated settings.
  const autoRepair2 = await postSetup(studio2.url, { host: 'codex', transport: 'http', installSkills: false, verify: true });
  assert.equal(autoRepair2.status, 200);
  assert.equal(autoRepair2.payload.setup.endpoint, studio2.mcpEndpoint);
  assert.equal(autoRepair2.payload.verification?.ok, true);
  const codexDoc2 = parseConfig('toml', await readFile(fixture.codexConfig, 'utf8'));
  assert.equal(lookup(codexDoc2, ['model']), 'keep-codex-model');
  assert.equal(lookup(codexDoc2, ['mcp_servers', 'other_tool', 'url']), 'http://127.0.0.1:8888/mcp');
  assert.equal(lookup(codexDoc2, ['mcp_servers', 'opentv', 'url']), studio2.mcpEndpoint);

  // Custom clients stay on custom.endpoint after Studio port change.
  const cursorRepair2 = await postSetup(studio2.url, { host: 'cursor', transport: 'http', installSkills: false, verify: true });
  assert.equal(cursorRepair2.payload.setup.endpoint, custom.endpoint);
  assert.equal(cursorRepair2.payload.verification?.ok, true);
  assert.equal((await getMcpConfig(studio2.url)).hostStatuses.cursor.status, 'connected');

  // Stop custom server and verify both Hub actions report the failure without rewriting destinations.
  await custom.close();
  for (const body of [
    { host: 'cursor', transport: 'http', installSkills: false, verify: true },
    { host: 'workbuddy', transport: 'http', installSkills: false, verify: true },
    { host: 'workbuddy', transport: 'http', launcherOnly: true, installSkills: false, verify: true },
  ]) {
    const res = await postSetup(studio2.url, body);
    assert.equal(res.status, 200);
    assert.equal(res.payload.setup.transport, 'http');
    assert.equal(res.payload.setup.endpoint, custom.endpoint);
    assert.equal(res.payload.verification?.ok, false);
    assert.equal(res.payload.verification?.target, custom.endpoint);
    assert.equal(res.payload.verification?.code, 'MCP_HTTP_UNREACHABLE');
    assert.ok(String(res.payload.verification?.error ?? '').includes(custom.endpoint));
  }

  // Restart Studio again and confirm saved configs and unrelated settings survived intact.
  await closeStudio2();
  const studio3 = await startStudio();
  fixture.trackClose(() => studio3.studio.close());
  await getMcpConfig(studio3.url);

  const finalState = await fixture.readInstallState();
  assert.equal(finalState.hosts.cursor.endpoint, custom.endpoint);
  assert.equal(finalState.hosts.cursor.chosenEndpoint, true);
  assert.equal(finalState.hosts.workbuddy.endpoint, custom.endpoint);
  assert.equal(finalState.hosts.workbuddy.chosenEndpoint, true);
  assert.equal(finalState.hosts.workbuddy.transport, 'http');

  const finalCursor = JSON.parse(await readFile(fixture.cursorConfig, 'utf8'));
  assert.equal(finalCursor.customSetting, 'preserve-cursor');
  assert.deepEqual(finalCursor.mcpServers.otherTool, { url: 'http://127.0.0.1:9999/mcp' });
  assert.deepEqual(finalCursor.mcpServers.opentv, { url: custom.endpoint });
});

test('authenticated Desktop Studio clears stale status for chosen custom hosts and keeps Studio credentials separate from custom destinations', async t => {
  const fixture = await createHubFixture(t, { OPENTV_DESKTOP_APP: '1' });
  const custom = await startCustomMcpServer();
  fixture.trackClose(() => custom.close());

  const hostOptions = { home: fixture.opentvHome, projectsDir: fixture.projectsDir, env: fixture.env, installSkills: false };
  await setupMcpHost({ ...hostOptions, host: 'workbuddy', transport: 'http', endpoint: custom.endpoint });
  await setupMcpHost({ ...hostOptions, host: 'cursor', transport: 'http', endpoint: custom.endpoint });

  const startDesktopStudio = async () => {
    const studio = await createServer({
      configPath: fixture.configPath, projectsDir: fixture.projectsDir,
      runtimeStatePath: fixture.runtimeStatePath, enableWatcher: false, writeRuntimeState: true,
    });
    const bound = await studio.listen(0, '127.0.0.1');
    const runtime = JSON.parse(await readFile(fixture.runtimeStatePath, 'utf8')) as {
      apiToken: string; mcpToken: string; mcpUrl: string;
    };
    return { studio, url: bound.url, ...runtime };
  };

  const studio1 = await startDesktopStudio();
  let studio1Closed = false;
  const closeStudio1 = async () => { if (!studio1Closed) { studio1Closed = true; await studio1.studio.close(); } };
  fixture.trackClose(closeStudio1);

  const codex1 = await postSetup(studio1.url, { host: 'codex', transport: 'http', installSkills: false, verify: true }, studio1.apiToken);
  assert.equal(codex1.status, 200);
  assert.equal(codex1.payload.setup.endpoint, studio1.mcpUrl);
  assert.equal(codex1.payload.verification?.ok, true);

  for (const body of [
    { host: 'cursor', transport: 'http', installSkills: false, verify: true },
    { host: 'workbuddy', transport: 'http', installSkills: false, verify: true },
    { host: 'workbuddy', transport: 'http', launcherOnly: true, installSkills: false, verify: true },
  ]) {
    const res = await postSetup(studio1.url, body, studio1.apiToken);
    assert.equal(res.status, 200);
    assert.equal(res.payload.setup.transport, 'http');
    assert.equal(res.payload.setup.endpoint, custom.endpoint);
    assert.equal(res.payload.verification?.ok, true);
    assert.equal(res.payload.verification?.target, custom.endpoint);
  }

  // Studio bearer token must never be sent to custom endpoints or exposed in custom client snippets.
  assert.ok(custom.seenAuthHeaders.every(header => header === undefined));
  const cfg1 = await getMcpConfig(studio1.url, studio1.apiToken);
  const cursorCfg1 = cfg1.clients.find((c: { hostId: string }) => c.hostId === 'cursor');
  const workbuddyCfg1 = cfg1.clients.find((c: { hostId: string }) => c.hostId === 'workbuddy');
  const codexCfg1 = cfg1.clients.find((c: { hostId: string }) => c.hostId === 'codex');
  assert.equal(cursorCfg1.connection.status, 'connected');
  assert.equal(workbuddyCfg1.connection.status, 'handoff_ready');
  assert.deepEqual(JSON.parse(workbuddyCfg1.httpConfigText).mcpServers.opentv, { type: 'http', url: custom.endpoint });
  assert.ok(!cursorCfg1.httpConfigText.includes(studio1.mcpToken));
  assert.ok(!workbuddyCfg1.httpConfigText.includes(studio1.mcpToken));
  assert.ok(codexCfg1.httpConfigText.includes(`Bearer ${studio1.mcpToken}`));

  // Restart Desktop Studio on a new port; startup sync rotates automatic codex while custom hosts stay connected without Studio credentials.
  await closeStudio1();
  const studio2 = await startDesktopStudio();
  fixture.trackClose(() => studio2.studio.close());
  const cfg2 = await getMcpConfig(studio2.url, studio2.apiToken);
  assert.equal(cfg2.hostStatuses.cursor.status, 'connected');
  assert.equal(cfg2.hostStatuses.codex.status, 'connected');
  assert.equal(cfg2.hostStatuses.workbuddy.status, 'handoff_ready');

  const codexDoc = parseConfig('toml', await readFile(fixture.codexConfig, 'utf8'));
  assert.equal(lookup(codexDoc, ['model']), 'keep-codex-model');
  assert.equal(lookup(codexDoc, ['mcp_servers', 'other_tool', 'url']), 'http://127.0.0.1:8888/mcp');
  assert.equal(lookup(codexDoc, ['mcp_servers', 'opentv', 'url']), studio2.mcpUrl);
  assert.equal(lookup(codexDoc, ['mcp_servers', 'opentv', 'http_headers', 'Authorization']), `Bearer ${studio2.mcpToken}`);

  const cursorDoc = JSON.parse(await readFile(fixture.cursorConfig, 'utf8'));
  assert.equal(cursorDoc.customSetting, 'preserve-cursor');
  assert.deepEqual(cursorDoc.mcpServers.otherTool, { url: 'http://127.0.0.1:9999/mcp' });
  assert.deepEqual(cursorDoc.mcpServers.opentv, { url: custom.endpoint });

  await custom.close();
  const cursorFail = await postSetup(studio2.url, { host: 'cursor', transport: 'http', installSkills: false, verify: true }, studio2.apiToken);
  assert.equal(cursorFail.status, 200);
  assert.equal(cursorFail.payload.setup.endpoint, custom.endpoint);
  assert.equal(cursorFail.payload.verification?.ok, false);
  assert.equal(cursorFail.payload.verification?.target, custom.endpoint);

  const stateAfter = await fixture.readInstallState();
  assert.equal(stateAfter.hosts.cursor.endpoint, custom.endpoint);
  assert.equal(stateAfter.hosts.cursor.chosenEndpoint, true);
  assert.equal(stateAfter.hosts.workbuddy.endpoint, custom.endpoint);
  assert.equal(stateAfter.hosts.workbuddy.chosenEndpoint, true);
});

test('Repair reconnects unmarked automatic, old standalone Hub, and startup-adopted installations while keeping deliberately chosen addresses', async t => {
  const fixture = await createHubFixture(t);
  const custom = await startCustomMcpServer();
  fixture.trackClose(() => custom.close());

  const hostOptions = { home: fixture.opentvHome, projectsDir: fixture.projectsDir, env: fixture.env, installSkills: false };
  const deadPortA = 'http://127.0.0.1:42000/mcp';
  const deadPortOldHub = 'http://127.0.0.1:42311/mcp';
  const deadPortAdopted = 'http://127.0.0.1:44621/mcp';

  // 1) Unmarked automatic client (codex) on port 42000: no desktopEndpoint, no chosenEndpoint.
  await setupMcpHost({ ...hostOptions, host: 'codex', transport: 'http', endpoint: deadPortA });
  // 2) Old standalone Hub installation (cursor) on 42311: desktopEndpoint === 'custom', no chosenEndpoint.
  await setupMcpHost({ ...hostOptions, host: 'cursor', transport: 'http', endpoint: deadPortOldHub });
  // 3) Deliberately chosen custom client (claude) on custom.endpoint: chosenEndpoint === true.
  const claudeConfig = path.join(fixture.root, '.claude', '.claude.json');
  await mkdir(path.dirname(claudeConfig), { recursive: true });
  await writeFile(claudeConfig, JSON.stringify({ otherFlag: true, mcpServers: {} }, null, 2));
  await setupMcpHost({ ...hostOptions, host: 'claude', transport: 'http', endpoint: custom.endpoint });
  // 4) Deliberately chosen custom WorkBuddy on custom.endpoint.
  await setupMcpHost({ ...hostOptions, host: 'workbuddy', transport: 'http', endpoint: custom.endpoint });
  // 5) Non-loopback deliberately chosen endpoint (windsurf).
  await setupMcpHost({ ...hostOptions, host: 'windsurf', transport: 'http', endpoint: 'https://remote.example.invalid/mcp' });

  // Strip chosenEndpoint (and desktopEndpoint for unmarked automatic codex) to model pre-#951 state.
  const seeded = await fixture.readInstallState();
  delete seeded.hosts.codex.desktopEndpoint;
  delete seeded.hosts.codex.chosenEndpoint;
  assert.equal(seeded.hosts.cursor.desktopEndpoint, 'custom');
  delete seeded.hosts.cursor.chosenEndpoint;
  await writeFile(fixture.statePath, JSON.stringify(seeded, null, 2));

  // 6) Startup-adopted record (agy) from an existing config file on 44621.
  const agyDir = path.join(fixture.root, '.gemini', 'config');
  await mkdir(agyDir, { recursive: true });
  const agyConfig = path.join(agyDir, 'mcp_config.json');
  await writeFile(agyConfig, JSON.stringify({
    unrelatedAgy: 'keep',
    mcpServers: { opentv: { url: deadPortAdopted, timeoutSeconds: 1200 } },
  }, null, 2));
  const adopted = await bootstrapDetectedMcpHosts({
    home: fixture.opentvHome, projectsDir: fixture.projectsDir, env: { ...fixture.env, OPENTV_AUTO_CONNECT_MCP: '1', PATH: '' },
    endpoint: deadPortAdopted, installSkills: false, applicationsDirs: [],
  });
  assert.ok(adopted.connectedHosts.includes('agy'));
  assert.equal((await fixture.readInstallState()).hosts.agy.chosenEndpoint, undefined);

  const studio = await createServer({
    configPath: fixture.configPath, projectsDir: fixture.projectsDir,
    runtimeStatePath: fixture.runtimeStatePath, enableWatcher: false, writeRuntimeState: false,
  });
  const bound = await studio.listen(0, '127.0.0.1');
  fixture.trackClose(() => studio.close());
  const studioEndpoint = `${bound.url}/mcp`;

  // Before Repair: unmarked codex, old-Hub cursor, and adopted agy are outdated; chosen claude is connected.
  const before = await getMcpConfig(bound.url);
  assert.equal(before.hostStatuses.codex.status, 'outdated');
  assert.equal(before.hostStatuses.cursor.status, 'outdated');
  assert.equal(before.hostStatuses.agy.status, 'outdated');
  assert.equal(before.hostStatuses.claude.status, 'connected');
  assert.equal(before.hostStatuses.workbuddy.status, 'handoff_ready');

  // Repair each non-chosen host: all three must follow Studio without becoming custom.
  for (const host of ['codex', 'cursor', 'agy']) {
    const res = await postSetup(bound.url, { host, transport: 'http', installSkills: false, verify: true });
    assert.equal(res.status, 200, host);
    assert.equal(res.payload.setup.endpoint, studioEndpoint, host);
    assert.equal(res.payload.verification?.ok, true, host);
    assert.equal(res.payload.verification?.target, studioEndpoint, host);
  }

  // Repair deliberately chosen claude and WorkBuddy: both must retain custom.endpoint.
  const claudeRepair = await postSetup(bound.url, { host: 'claude', transport: 'http', installSkills: false, verify: true });
  assert.equal(claudeRepair.payload.setup.endpoint, custom.endpoint);
  assert.equal(claudeRepair.payload.verification?.ok, true);
  assert.equal(claudeRepair.payload.verification?.target, custom.endpoint);

  const workbuddyRepair = await postSetup(bound.url, { host: 'workbuddy', transport: 'http', installSkills: false, verify: true });
  assert.equal(workbuddyRepair.payload.setup.endpoint, custom.endpoint);
  assert.equal(workbuddyRepair.payload.verification?.ok, true);

  // Hub status and saved destinations must agree after every repair.
  const after = await getMcpConfig(bound.url);
  for (const host of ['codex', 'cursor', 'agy', 'claude']) {
    assert.equal(after.hostStatuses[host].status, 'connected', host);
  }
  const workbuddyAfter = after.clients.find((c: { hostId: string }) => c.hostId === 'workbuddy');
  assert.equal(workbuddyAfter.httpEndpoint, custom.endpoint);
  assert.deepEqual(JSON.parse(workbuddyAfter.httpConfigText).mcpServers.opentv, { type: 'http', url: custom.endpoint });

  const stateAfter = await fixture.readInstallState();
  for (const host of ['codex', 'cursor', 'agy']) {
    assert.equal(stateAfter.hosts[host].endpoint, studioEndpoint, host);
    assert.equal(stateAfter.hosts[host].chosenEndpoint, undefined, host);
    assert.notEqual(stateAfter.hosts[host].desktopEndpoint, 'custom', host);
  }
  assert.equal(stateAfter.hosts.claude.endpoint, custom.endpoint);
  assert.equal(stateAfter.hosts.claude.chosenEndpoint, true);
  assert.equal(JSON.parse(await readFile(fixture.cursorConfig, 'utf8')).customSetting, 'preserve-cursor');
  assert.equal(JSON.parse(await readFile(agyConfig, 'utf8')).unrelatedAgy, 'keep');
  assert.equal(JSON.parse(await readFile(claudeConfig, 'utf8')).otherFlag, true);

  // Externally editing a chosen host's config must surface external_conflict rather than connected.
  await writeFile(claudeConfig, JSON.stringify({ otherFlag: true, mcpServers: { opentv: { type: 'http', url: 'http://127.0.0.1:49999/mcp' } } }));
  assert.equal((await getMcpConfig(bound.url)).hostStatuses.claude.status, 'external_conflict');

  // Non-loopback chosen endpoint is preserved and fails verification cleanly without making an outbound probe.
  const remoteRes = await postSetup(bound.url, { host: 'windsurf', transport: 'http', installSkills: false, verify: true });
  assert.equal(remoteRes.status, 200);
  assert.equal(remoteRes.payload.setup.endpoint, 'https://remote.example.invalid/mcp');
  assert.equal(remoteRes.payload.verification?.ok, false);
  assert.equal(remoteRes.payload.verification?.code, 'MCP_ENDPOINT_INVALID');

  // launcherOnly with stdio must not clobber WorkBuddy's saved custom HTTP record.
  const stdioLauncher = await postSetup(bound.url, { host: 'workbuddy', transport: 'stdio', launcherOnly: true, installSkills: false, verify: false });
  assert.equal(stdioLauncher.status, 200);
  const workbuddyFinal = (await fixture.readInstallState()).hosts.workbuddy;
  assert.equal(workbuddyFinal.transport, 'http');
  assert.equal(workbuddyFinal.endpoint, custom.endpoint);
  assert.equal(workbuddyFinal.chosenEndpoint, true);

  // Explicit invalid body.endpoint is rejected with 400.
  const invalidExplicit = await postSetup(bound.url, {
    host: 'cursor', transport: 'http', endpoint: 'https://remote.example.invalid/mcp', installSkills: false, verify: false,
  });
  assert.equal(invalidExplicit.status, 400);
});

test('exact-match chosen endpoints restore Desktop Studio authorization while non-matching custom endpoints receive no credentials', async t => {
  const fixture = await createHubFixture(t, { OPENTV_DESKTOP_APP: '1' });
  const otherCustom = await startCustomMcpServer();
  fixture.trackClose(() => otherCustom.close());

  const startDesktopStudio = async () => {
    const studio = await createServer({
      configPath: fixture.configPath, projectsDir: fixture.projectsDir,
      runtimeStatePath: fixture.runtimeStatePath, enableWatcher: false, writeRuntimeState: true,
    });
    const bound = await studio.listen(0, '127.0.0.1');
    const runtime = JSON.parse(await readFile(fixture.runtimeStatePath, 'utf8')) as {
      apiToken: string; mcpToken: string; mcpUrl: string;
    };
    return { studio, url: bound.url, ...runtime };
  };

  const studio1 = await startDesktopStudio();
  let studio1Closed = false;
  const closeStudio1 = async () => { if (!studio1Closed) { studio1Closed = true; await studio1.studio.close(); } };
  fixture.trackClose(closeStudio1);

  // Configure Cursor and WorkBuddy on studio1's exact address without session credentials,
  // plus Claude on a separate custom endpoint.
  const hostOptions = { home: fixture.opentvHome, projectsDir: fixture.projectsDir, env: fixture.env, installSkills: false };
  const claudeConfig = path.join(fixture.root, '.claude', '.claude.json');
  await mkdir(path.dirname(claudeConfig), { recursive: true });
  await writeFile(claudeConfig, JSON.stringify({ mcpServers: {} }, null, 2));
  await setupMcpHost({ ...hostOptions, host: 'cursor', transport: 'http', endpoint: studio1.mcpUrl });
  await setupMcpHost({ ...hostOptions, host: 'workbuddy', transport: 'http', endpoint: studio1.mcpUrl });
  await setupMcpHost({ ...hostOptions, host: 'claude', transport: 'http', endpoint: otherCustom.endpoint });

  // Before Repair, Cursor lacks Studio's bearer on the exact-match address and must report outdated.
  const before = await getMcpConfig(studio1.url, studio1.apiToken);
  assert.equal(before.hostStatuses.cursor.status, 'outdated');
  assert.match(before.hostStatuses.cursor.reason ?? '', /authorization/i);
  assert.equal(before.hostStatuses.claude.status, 'connected');

  // Repair on Cursor and Prepare Launcher on WorkBuddy authenticate against studio1 (no 401).
  const cursorRepair = await postSetup(studio1.url, { host: 'cursor', transport: 'http', installSkills: false, verify: true }, studio1.apiToken);
  assert.equal(cursorRepair.status, 200);
  assert.equal(cursorRepair.payload.setup.endpoint, studio1.mcpUrl);
  assert.equal(cursorRepair.payload.verification?.ok, true);

  const workbuddyPrepare = await postSetup(studio1.url, { host: 'workbuddy', transport: 'http', installSkills: false, verify: true }, studio1.apiToken);
  assert.equal(workbuddyPrepare.status, 200);
  assert.equal(workbuddyPrepare.payload.setup.transport, 'http');
  assert.equal(workbuddyPrepare.payload.setup.endpoint, studio1.mcpUrl);
  assert.equal(workbuddyPrepare.payload.verification?.ok, true);

  // Non-matching custom Claude verifies without Studio credentials.
  const claudeRepair = await postSetup(studio1.url, { host: 'claude', transport: 'http', installSkills: false, verify: true }, studio1.apiToken);
  assert.equal(claudeRepair.status, 200);
  assert.equal(claudeRepair.payload.verification?.ok, true);
  assert.ok(otherCustom.seenAuthHeaders.every(header => header === undefined));

  const cursorDoc = JSON.parse(await readFile(fixture.cursorConfig, 'utf8'));
  assert.equal(cursorDoc.mcpServers.opentv.url, studio1.mcpUrl);
  assert.equal(cursorDoc.mcpServers.opentv.headers?.Authorization, `Bearer ${studio1.mcpToken}`);
  const claudeDoc = JSON.parse(await readFile(claudeConfig, 'utf8'));
  assert.equal(claudeDoc.mcpServers.opentv.headers, undefined);

  // Hub status and copied snippets consistently reflect exact-match auth vs separate custom credentials.
  const after1 = await getMcpConfig(studio1.url, studio1.apiToken);
  assert.equal(after1.hostStatuses.cursor.status, 'connected');
  assert.equal(after1.hostStatuses.claude.status, 'connected');
  const workbuddy1 = after1.clients.find((c: { hostId: string }) => c.hostId === 'workbuddy');
  const claude1 = after1.clients.find((c: { hostId: string }) => c.hostId === 'claude');
  assert.equal(JSON.parse(workbuddy1.httpConfigText).mcpServers.opentv.headers?.Authorization, `Bearer ${studio1.mcpToken}`);
  assert.ok(!claude1.httpConfigText.includes(studio1.mcpToken));

  // When Desktop Studio restarts on a different port, exact match ends: Cursor's old bearer is outdated
  // and WorkBuddy's copied snippet no longer receives Studio credentials.
  await closeStudio1();
  const studio2 = await startDesktopStudio();
  fixture.trackClose(() => studio2.studio.close());
  assert.notEqual(studio2.mcpUrl, studio1.mcpUrl);
  const after2 = await getMcpConfig(studio2.url, studio2.apiToken);
  assert.equal(after2.hostStatuses.cursor.status, 'outdated');
  assert.equal(after2.hostStatuses.claude.status, 'connected');
  const workbuddy2 = after2.clients.find((c: { hostId: string }) => c.hostId === 'workbuddy');
  assert.deepEqual(JSON.parse(workbuddy2.httpConfigText).mcpServers.opentv, { type: 'http', url: studio1.mcpUrl });
  assert.ok(!workbuddy2.httpConfigText.includes(studio2.mcpToken));
});

test('endpoint delimiters normalize consistently and failed verification stays visible in Hub status until fixed or reconfigured', async t => {
  const fixture = await createHubFixture(t);
  const customA = await startCustomMcpServer();
  fixture.trackClose(() => customA.close());
  const customB = await startCustomMcpServer();
  fixture.trackClose(() => customB.close());

  const studio = await createServer({
    configPath: fixture.configPath, projectsDir: fixture.projectsDir,
    runtimeStatePath: fixture.runtimeStatePath, enableWatcher: false, writeRuntimeState: false,
  });
  const bound = await studio.listen(0, '127.0.0.1');
  fixture.trackClose(() => studio.close());

  // Empty trailing delimiters (/mcp?, /mcp?#) normalize cleanly across saving, verifying, and previewing.
  const cursorWithDelim = await postSetup(bound.url, {
    host: 'cursor', transport: 'http', endpoint: `${customA.endpoint}?`, installSkills: false, verify: true,
  });
  assert.equal(cursorWithDelim.status, 200);
  assert.equal(cursorWithDelim.payload.setup.endpoint, customA.endpoint);
  assert.equal(cursorWithDelim.payload.verification?.ok, true);
  assert.equal(cursorWithDelim.payload.verification?.target, customA.endpoint);

  await setupMcpHost({
    home: fixture.opentvHome, projectsDir: fixture.projectsDir, env: fixture.env,
    host: 'workbuddy', transport: 'http', endpoint: `${customA.endpoint}?#`, installSkills: false,
  });
  const workbuddyVerify = await postSetup(bound.url, {
    host: 'workbuddy', transport: 'http', installSkills: false, verify: true,
  });
  assert.equal(workbuddyVerify.status, 200);
  assert.equal(workbuddyVerify.payload.setup.endpoint, customA.endpoint);
  assert.equal(workbuddyVerify.payload.verification?.ok, true);

  const savedNormalized = await fixture.readInstallState();
  assert.equal(savedNormalized.hosts.cursor.endpoint, customA.endpoint);
  assert.equal(savedNormalized.hosts.workbuddy.endpoint, customA.endpoint);
  assert.equal(JSON.parse(await readFile(fixture.cursorConfig, 'utf8')).mcpServers.opentv.url, customA.endpoint);
  const cfgOk = await getMcpConfig(bound.url);
  assert.equal(cfgOk.hostStatuses.cursor.status, 'connected');
  assert.equal(cfgOk.hostStatuses.workbuddy.status, 'handoff_ready');
  assert.equal(cfgOk.clients.find((c: { hostId: string }) => c.hostId === 'workbuddy').httpEndpoint, customA.endpoint);

  // Non-empty query or hash must still be rejected.
  assert.equal((await postSetup(bound.url, { host: 'cursor', transport: 'http', endpoint: `${customA.endpoint}?token=x`, installSkills: false, verify: false })).status, 400);
  assert.equal((await postSetup(bound.url, { host: 'cursor', transport: 'http', endpoint: `${customA.endpoint}#frag`, installSkills: false, verify: false })).status, 400);

  // Stop customA: Repair/Prepare Launcher fail verification and Hub refresh retains outdated status instead of connected.
  const customPort = customA.port;
  await customA.close();
  const cursorFail = await postSetup(bound.url, { host: 'cursor', transport: 'http', installSkills: false, verify: true });
  assert.equal(cursorFail.payload.verification?.ok, false);
  assert.equal(cursorFail.payload.verification?.code, 'MCP_HTTP_UNREACHABLE');
  const workbuddyFail = await postSetup(bound.url, { host: 'workbuddy', transport: 'http', installSkills: false, verify: true });
  assert.equal(workbuddyFail.payload.verification?.ok, false);

  for (let refresh = 0; refresh < 2; refresh += 1) {
    const cfgFailed = await getMcpConfig(bound.url);
    assert.equal(cfgFailed.hostStatuses.cursor.status, 'outdated');
    assert.ok(String(cfgFailed.hostStatuses.cursor.reason ?? '').includes(customA.endpoint));
    assert.ok(cfgFailed.failedHosts.includes('cursor'));
    assert.equal(cfgFailed.hostStatuses.workbuddy.status, 'outdated');
    assert.ok(String(cfgFailed.hostStatuses.workbuddy.reason ?? '').includes(customA.endpoint));
    assert.ok(cfgFailed.failedHosts.includes('workbuddy'));
  }

  // Restart custom server on the same port and Repair Cursor -> Hub clears failed status back to connected.
  const restartedA = await startCustomMcpServer(customPort);
  fixture.trackClose(() => restartedA.close());
  const cursorRecovered = await postSetup(bound.url, { host: 'cursor', transport: 'http', installSkills: false, verify: true });
  assert.equal(cursorRecovered.payload.verification?.ok, true);
  const cfgAfterRecover = await getMcpConfig(bound.url);
  assert.equal(cfgAfterRecover.hostStatuses.cursor.status, 'connected');
  assert.ok(!cfgAfterRecover.failedHosts.includes('cursor'));

  // Reconfiguring WorkBuddy to a different endpoint clears its stale failure on refresh.
  await setupMcpHost({
    home: fixture.opentvHome, projectsDir: fixture.projectsDir, env: fixture.env,
    host: 'workbuddy', transport: 'http', endpoint: customB.endpoint, installSkills: false,
  });
  const cfgAfterReconfig = await getMcpConfig(bound.url);
  assert.equal(cfgAfterReconfig.hostStatuses.workbuddy.status, 'handoff_ready');
  assert.ok(!cfgAfterReconfig.failedHosts.includes('workbuddy'));
});

test('launcher-only preparations for other destinations do not alter installed status', async t => {
  const fixture = await createHubFixture(t);
  const customA = await startCustomMcpServer();
  const customB = await startCustomMcpServer();
  const dead = await startCustomMcpServer();
  const deadEndpoint = dead.endpoint;
  await dead.close();
  fixture.trackClose(() => customA.close());
  fixture.trackClose(() => customB.close());

  const studio = await createServer({
    configPath: fixture.configPath, projectsDir: fixture.projectsDir,
    runtimeStatePath: fixture.runtimeStatePath, enableWatcher: false, writeRuntimeState: false,
  });
  const bound = await studio.listen(0, '127.0.0.1');
  fixture.trackClose(() => studio.close());

  // Connect Codex automatically and Cursor to customA (then stop customA so Cursor fails).
  assert.equal((await postSetup(bound.url, { host: 'codex', transport: 'http', installSkills: false, verify: true })).status, 200);
  assert.equal((await postSetup(bound.url, { host: 'cursor', transport: 'http', endpoint: customA.endpoint, installSkills: false, verify: true })).status, 200);
  const portA = customA.port;
  await customA.close();
  const failRes = await postSetup(bound.url, { host: 'cursor', transport: 'http', installSkills: false, verify: true });
  assert.equal(failRes.payload.verification?.ok, false);

  // Unverified stdio launcher-only prep and verified alternate HTTP prep must keep Cursor's failure.
  assert.equal((await postSetup(bound.url, { host: 'cursor', transport: 'stdio', launcherOnly: true, installSkills: false, verify: false })).status, 200);
  assert.equal((await postSetup(bound.url, { host: 'cursor', transport: 'http', endpoint: customB.endpoint, launcherOnly: true, installSkills: false, verify: true })).status, 200);
  const cfgStillFailed = await getMcpConfig(bound.url);
  assert.equal(cfgStillFailed.hostStatuses.cursor.status, 'outdated');
  assert.ok(cfgStillFailed.failedHosts.includes('cursor'));

  // Unavailable alternate HTTP launcher-only prep must not mark working Codex outdated.
  const codexLauncher = await postSetup(bound.url, { host: 'codex', transport: 'http', endpoint: deadEndpoint, launcherOnly: true, installSkills: false, verify: true });
  assert.equal(codexLauncher.payload.verification?.ok, false);
  const cfgCodexOk = await getMcpConfig(bound.url);
  assert.equal(cfgCodexOk.hostStatuses.codex.status, 'connected');
  assert.ok(!cfgCodexOk.failedHosts.includes('codex'));

  // Verifying the installed destination itself (even launcherOnly) clears the failure.
  const restartedA = await startCustomMcpServer(portA);
  fixture.trackClose(() => restartedA.close());
  const cleared = await postSetup(bound.url, { host: 'cursor', transport: 'http', endpoint: restartedA.endpoint, launcherOnly: true, installSkills: false, verify: true });
  assert.equal(cleared.payload.verification?.ok, true);
  const cfgCleared = await getMcpConfig(bound.url);
  assert.equal(cfgCleared.hostStatuses.cursor.status, 'connected');
  assert.ok(!cfgCleared.failedHosts.includes('cursor'));
});


test('createHubFixture isolates MCP Hub endpoints from outer CODEX_HOME while leaving external Codex config untouched', async t => {
  const outerCodexDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'outer-codex-home-')));
  const outerCodexConfig = path.join(outerCodexDir, 'config.toml');
  const outerContents = 'model = "developer-codex-model"\n\n[mcp_servers.opentv]\nurl = "http://127.0.0.1:45123/mcp"\n';
  await writeFile(outerCodexConfig, outerContents);
  applyIsolatedEnv(t, { CODEX_HOME: outerCodexDir });

  const fixture = await createHubFixture(t);
  assert.equal(rawProcessEnv().CODEX_HOME, undefined);
  assert.equal(fixture.env.CODEX_HOME, undefined);

  const studio = await createServer({
    configPath: fixture.configPath, projectsDir: fixture.projectsDir,
    runtimeStatePath: fixture.runtimeStatePath, enableWatcher: false, writeRuntimeState: false,
  });
  const bound = await studio.listen(0, '127.0.0.1');
  fixture.trackClose(() => studio.close());

  const setupRes = await postSetup(bound.url, { host: 'codex', transport: 'http', installSkills: false, verify: true });
  assert.equal(setupRes.status, 200);
  assert.equal(setupRes.payload.setup.endpoint, `${bound.url}/mcp`);
  assert.equal(setupRes.payload.verification?.ok, true);

  assert.equal(await readFile(outerCodexConfig, 'utf8'), outerContents);
  const innerDoc = parseConfig('toml', await readFile(fixture.codexConfig, 'utf8'));
  assert.equal(lookup(innerDoc, ['model']), 'keep-codex-model');
  assert.equal(lookup(innerDoc, ['mcp_servers', 'opentv', 'url']), `${bound.url}/mcp`);
});
