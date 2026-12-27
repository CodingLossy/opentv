import { BRAND, CURRENT_MAC_HELPER } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AcpMcpServerEntry } from '../server/agents/adapters.ts';
import { clearAgentDiscoveryCache, waitForAgentDiscoveryIdle } from '../server/agents/discovery.ts';
import { buildAcpMcpServers } from '../server/agents/runtime.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { loadLocalEnvOnce, ProviderService } from '../server/providers/store.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATHS_TS_PATH = path.join(REPO_ROOT, 'server', 'paths.ts');
const PATHS_MJS_URL = new URL('../server/paths.mjs', import.meta.url).href;

async function captureAcpMcpServers(
  t: TestContext,
  options: {
    bundleMode: boolean;
    envOverrides?: Record<string, string | undefined>;
    prependPath?: string[];
  },
): Promise<{
  mcpServers: AcpMcpServerEntry[];
  repoRoot: string;
  projectsRoot: string;
  configPath: string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-acp-mcp-'));
  const repoRoot = path.join(dir, options.bundleMode ? 'app-server' : 'repo');
  const projectsRoot = path.join(dir, 'projects');
  const binDir = path.join(dir, 'bin');
  const configPath = path.join(dir, 'config.json');
  const capturePath = path.join(dir, 'mcp-servers.json');

  await mkdir(path.join(repoRoot, 'mcp'), { recursive: true });
  await mkdir(projectsRoot, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    path.join(repoRoot, 'mcp', options.bundleMode ? 'index.mjs' : 'index.ts'),
    '// fixture mcp entry\n',
    'utf8',
  );
  await writeFile(configPath, JSON.stringify({ settings: {} }), 'utf8');

  const fakeAgy = path.join(binDir, 'agy');
  await writeFile(
    fakeAgy,
    `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] !== 'acp') process.exit(2);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  let result = {};
  if (msg.method === 'session/new') {
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(msg.params?.mcpServers ?? [], null, 2));
    result = { sessionId: 'acp-fixture-session' };
  } else if (msg.method === 'session/prompt') {
    console.log(JSON.stringify({
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok' } } },
    }));
  }
  if (msg.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  }
});
`,
    { mode: 0o700 },
  );

  const originalEnv = process.env;
  loadLocalEnvOnce(dir);
  const nextEnv: NodeJS.ProcessEnv = {
    HOME: dir,
    PATH: [...(options.prependPath ?? []), binDir].join(path.delimiter),
    OPENTV_HOME: dir,
    OPENTV_TELEMETRY: '0',
    OPENTV_CONFIG_PATH: configPath,
  };
  for (const [key, value] of Object.entries(options.envOverrides ?? {})) {
    if (value === undefined) delete nextEnv[key];
    else nextEnv[key] = value;
  }
  process.env = nextEnv;
  clearAgentDiscoveryCache();

  t.after(async () => {
    await waitForAgentDiscoveryIdle();
    process.env = originalEnv;
    clearAgentDiscoveryCache();
    await rm(dir, { recursive: true, force: true });
  });

  const query = options.bundleMode ? '?acp-mcp-bundle-test' : '?acp-mcp-source-test';
  const hook = options.bundleMode
    ? registerHooks({
        resolve(specifier, context, next) {
          if (specifier === '../paths.ts' && context.parentURL?.includes('/server/agents/runtime.ts')) {
            return { url: PATHS_MJS_URL, shortCircuit: true };
          }
          return next(specifier, context);
        },
        load(url, context, next) {
          if (url === PATHS_MJS_URL) {
            const source = stripTypeScriptTypes(readFileSync(PATHS_TS_PATH, 'utf8'));
            return { format: 'module', source, shortCircuit: true };
          }
          return next(url, context);
        },
      })
    : null;

  const { AgentRuntime } = await import(`../server/agents/runtime.ts${query}`).finally(() => {
    hook?.deregister();
  });

  const projectStore = new ProjectStore(projectsRoot);
  const { project, canvas } = await projectStore.createProject({ name: 'ACP MCP fixture' });
  const runtime = new AgentRuntime({
    projectStore,
    providers: new ProviderService(configPath),
    repoRoot,
    mcpUrl: 'http://127.0.0.1:41730/mcp',
  });
  const session = await runtime.createSession(project.id, {
    agentId: 'agy',
    canvasId: canvas.id,
    mode: 'auto',
  });
  await runtime.sendMessage(project.id, session.id, { content: 'List canvas nodes' });
  const mcpServers = JSON.parse(await readFile(capturePath, 'utf8')) as AcpMcpServerEntry[];
  return { mcpServers, repoRoot, projectsRoot, configPath };
}

async function writeFakeOldNode(binDir: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const fakeNode = path.join(binDir, exeName);
  await writeFile(
    fakeNode,
    '#!/bin/sh\necho "v18.20.4" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  return fakeNode;
}

test(
  'ACP session/new launches bundled mcp/index.mjs with ELECTRON_RUN_AS_NODE=1 for Electron runtimes',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { mcpServers, repoRoot, projectsRoot, configPath } = await captureAcpMcpServers(t, {
      bundleMode: true,
      envOverrides: {
        ELECTRON_RUN_AS_NODE: '1',
      },
    });

    assert.equal(mcpServers.length, 1);
    const [entry] = mcpServers;
    assert.equal(entry.name, 'opentv');
    assert.equal(entry.command, process.execPath);
    assert.deepEqual(entry.args, [path.join(repoRoot, 'mcp', 'index.mjs')]);
    assert.equal(entry.args.includes('--experimental-strip-types'), false);
    assert.equal(existsSync(entry.args[0]!), true);

    const envMap = Object.fromEntries(entry.env.map((item) => [item.name, item.value]));
    assert.equal(envMap.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(envMap.OPENTV_PROJECTS_DIR, projectsRoot);
    assert.equal(envMap.OPENTV_PROJECTS_DIR_SOURCE, 'explicit');
    assert.equal(envMap.OPENTV_CONFIG_PATH, configPath);
    assert.match(envMap.OPENTV_MCP_URL ?? '', /^http:\/\/127\.0\.0\.1:41730\/mcp\?turn=/);
  },
);

test(
  'ACP session/new ignores an older node on PATH and keeps the current Electron runtime',
  { skip: process.platform === 'win32' },
  async (t) => {
    const fakeBinDir = await mkdtemp(path.join(tmpdir(), 'opentv-fake-old-node-'));
    t.after(() => rm(fakeBinDir, { recursive: true, force: true }));
    const fakeOldNode = await writeFakeOldNode(fakeBinDir);

    const { mcpServers, repoRoot, projectsRoot, configPath } = await captureAcpMcpServers(t, {
      bundleMode: true,
      prependPath: [fakeBinDir],
      envOverrides: {
        ELECTRON_RUN_AS_NODE: '1',
      },
    });

    assert.equal(mcpServers.length, 1);
    const [entry] = mcpServers;
    assert.equal(entry.name, 'opentv');
    assert.notEqual(entry.command, fakeOldNode);
    assert.equal(entry.command, process.execPath);
    assert.deepEqual(entry.args, [path.join(repoRoot, 'mcp', 'index.mjs')]);
    assert.equal(existsSync(entry.args[0]!), true);

    const envMap = Object.fromEntries(entry.env.map((item) => [item.name, item.value]));
    assert.equal(envMap.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(envMap.OPENTV_PROJECTS_DIR, projectsRoot);
    assert.equal(envMap.OPENTV_CONFIG_PATH, configPath);
    assert.match(envMap.OPENTV_MCP_URL ?? '', /^http:\/\/127\.0\.0\.1:41730\/mcp\?turn=/);
  },
);

test(
  'ACP session/new keeps source mcp/index.ts with --experimental-strip-types outside bundles',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { mcpServers, repoRoot, projectsRoot } = await captureAcpMcpServers(t, {
      bundleMode: false,
      envOverrides: {
        OPENTV_CONFIG_PATH: undefined,
      },
    });

    assert.equal(mcpServers.length, 1);
    const [entry] = mcpServers;
    assert.equal(entry.name, 'opentv');
    assert.equal(entry.command, process.execPath);
    assert.deepEqual(entry.args, ['--experimental-strip-types', path.join(repoRoot, 'mcp', 'index.ts')]);
    assert.equal(existsSync(entry.args[1]!), true);

    const envMap = Object.fromEntries(entry.env.map((item) => [item.name, item.value]));
    assert.equal(envMap.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(envMap.OPENTV_PROJECTS_DIR, projectsRoot);
    assert.equal(envMap.OPENTV_CONFIG_PATH, undefined);
    assert.match(envMap.OPENTV_MCP_URL ?? '', /^http:\/\/127\.0\.0\.1:41730\/mcp\?turn=/);
  },
);

test('buildAcpMcpServers reuses the current runtime instead of PATH node, resolves Electron Helper, and supports overrides', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-acp-mcp-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bundleRoot = path.join(dir, 'app-server');
  const sourceRoot = path.join(dir, 'source-repo');
  const projectsDir = path.join(dir, 'projects');
  const configPath = path.join(dir, 'config.json');
  const fakeNodeDir = path.join(dir, 'old-node-bin');
  const mcpUrl = 'http://127.0.0.1:41730/mcp?turn=00000000-0000-0000-0000-000000000001';

  await mkdir(path.join(bundleRoot, 'mcp'), { recursive: true });
  await writeFile(path.join(bundleRoot, 'mcp', 'index.mjs'), '// bundled mcp\n', 'utf8');
  await mkdir(path.join(sourceRoot, 'mcp'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'mcp', 'index.ts'), '// source mcp\n', 'utf8');
  const fakeOldNode = await writeFakeOldNode(fakeNodeDir);

  const fakeMainApp = path.join(dir, BRAND.internal.macBundleBaseName + '.app', 'Contents', 'MacOS', 'OpenTV');
  const fakeMacHelper = path.join(
    dir,
    BRAND.internal.macBundleBaseName + '.app',
    'Contents',
    'Frameworks',
    CURRENT_MAC_HELPER + '.app',
    'Contents',
    'MacOS',
    CURRENT_MAC_HELPER,
  );
  await mkdir(path.dirname(fakeMainApp), { recursive: true });
  await writeFile(fakeMainApp, '', 'utf8');
  await mkdir(path.dirname(fakeMacHelper), { recursive: true });
  await writeFile(fakeMacHelper, '', 'utf8');

  const originalEnv = process.env;
  const originalExecPath = process.execPath;
  const originalElectronVersion = (process.versions as Record<string, string | undefined>).electron;

  // 1. Packaged Electron (ELECTRON_RUN_AS_NODE=1) ignores older node on PATH and resolves macOS Helper.app
  try {
    process.env = {
      ...originalEnv,
      PATH: fakeNodeDir,
      ELECTRON_RUN_AS_NODE: '1',
    };
    process.execPath = fakeMainApp;
    const [bundledElectron] = buildAcpMcpServers({
      repoRoot: bundleRoot,
      projectsDir,
      mcpUrl,
      configPath,
      args: [path.join(bundleRoot, 'mcp', 'index.mjs')],
    });
    assert.equal(bundledElectron.name, 'opentv');
    assert.notEqual(bundledElectron.command, fakeOldNode);
    assert.equal(bundledElectron.command, process.platform === 'darwin' ? fakeMacHelper : fakeMainApp);
    assert.deepEqual(bundledElectron.args, [path.join(bundleRoot, 'mcp', 'index.mjs')]);
    assert.equal(bundledElectron.args.includes('--experimental-strip-types'), false);
    assert.equal(existsSync(bundledElectron.args[0]!), true);
    assert.deepEqual(Object.fromEntries(bundledElectron.env.map((e) => [e.name, e.value])), {
      ELECTRON_RUN_AS_NODE: '1',
      OPENTV_PROJECTS_DIR: projectsDir,
      OPENTV_MCP_URL: mcpUrl,
      OPENTV_CONFIG_PATH: configPath,
    });
  } finally {
    process.execPath = originalExecPath;
    process.env = originalEnv;
  }

  // 2. Packaged Electron detected via process.versions.electron (without ELECTRON_RUN_AS_NODE in parent env)
  try {
    const envWithoutFlag: NodeJS.ProcessEnv = { ...originalEnv, PATH: fakeNodeDir };
    delete envWithoutFlag.ELECTRON_RUN_AS_NODE;
    process.env = envWithoutFlag;
    process.execPath = fakeMacHelper;
    (process.versions as Record<string, string | undefined>).electron = '43.9.2';

    const [bundledViaVersions] = buildAcpMcpServers({
      repoRoot: bundleRoot,
      projectsDir,
      mcpUrl,
      args: [path.join(bundleRoot, 'mcp', 'index.mjs')],
    });
    assert.notEqual(bundledViaVersions.command, fakeOldNode);
    assert.equal(bundledViaVersions.command, fakeMacHelper);
    assert.deepEqual(Object.fromEntries(bundledViaVersions.env.map((e) => [e.name, e.value])), {
      ELECTRON_RUN_AS_NODE: '1',
      OPENTV_PROJECTS_DIR: projectsDir,
      OPENTV_MCP_URL: mcpUrl,
    });
  } finally {
    if (originalElectronVersion === undefined) {
      delete (process.versions as Record<string, string | undefined>).electron;
    } else {
      (process.versions as Record<string, string | undefined>).electron = originalElectronVersion;
    }
    process.execPath = originalExecPath;
    process.env = originalEnv;
  }

  // 3. Plain Node source mode uses current process.execPath without ELECTRON_RUN_AS_NODE and ignores PATH node
  try {
    const envWithoutFlag: NodeJS.ProcessEnv = { ...originalEnv, PATH: fakeNodeDir };
    delete envWithoutFlag.ELECTRON_RUN_AS_NODE;
    process.env = envWithoutFlag;
    delete (process.versions as Record<string, string | undefined>).electron;

    const [sourceEntry] = buildAcpMcpServers({
      repoRoot: sourceRoot,
      projectsDir,
      mcpUrl,
    });
    assert.notEqual(sourceEntry.command, fakeOldNode);
    assert.equal(sourceEntry.command, originalExecPath);
    assert.deepEqual(sourceEntry.args, ['--experimental-strip-types', path.join(sourceRoot, 'mcp', 'index.ts')]);
    assert.equal(existsSync(sourceEntry.args[1]!), true);
    assert.deepEqual(Object.fromEntries(sourceEntry.env.map((e) => [e.name, e.value])), {
      OPENTV_PROJECTS_DIR: projectsDir,
      OPENTV_MCP_URL: mcpUrl,
    });
  } finally {
    if (originalElectronVersion !== undefined) {
      (process.versions as Record<string, string | undefined>).electron = originalElectronVersion;
    }
    process.execPath = originalExecPath;
    process.env = originalEnv;
  }

  // 4. Explicit nodeRuntime and args injection overrides are preserved
  const [injectedEntry] = buildAcpMcpServers({
    repoRoot: bundleRoot,
    projectsDir,
    mcpUrl,
    nodeRuntime: {
      command: '/custom/runtime/node',
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
    args: [path.join(bundleRoot, 'mcp', 'index.mjs')],
  });
  assert.equal(injectedEntry.command, '/custom/runtime/node');
  assert.deepEqual(injectedEntry.args, [path.join(bundleRoot, 'mcp', 'index.mjs')]);
  assert.deepEqual(Object.fromEntries(injectedEntry.env.map((e) => [e.name, e.value])), {
    ELECTRON_RUN_AS_NODE: '1',
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_MCP_URL: mcpUrl,
  });
});

