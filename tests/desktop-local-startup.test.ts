import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';
import { createServer } from './fixtures/server.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';

async function localStartup(t: TestContext) {
  const webDistDir = resolve('web/dist');
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync(join(webDistDir, 'index.html'))) return t.skip('Requires a built Studio and Chrome');
  const dir = await mkdtemp(join(tmpdir(), 'studio-local-'));
  const environment = manageOpenDesignFixture(t, dir);
  const amr = join(dir, '.amr');
  environment.setEnvironment({ HOME: dir, USERPROFILE: dir, AMR_HOME: amr, PATH: browserTestConfig.path, OPENTV_TELEMETRY: '0' });
  const gate = Promise.withResolvers<void>();
  const server = await createServer({
    projectsDir: join(dir, 'projects'), configPath: join(dir, 'config.json'), templatesPath: join(dir, 'templates.json'),
    webDistDir, initialProxy: gate.promise, enableWatcher: false, writeRuntimeState: false, prismCatalog: { env: 'off' },
  });
  environment.trackStudio(server);
  const browser = await environment.launchBrowser({ executablePath, args: ['--no-sandbox'] });
  t.after(() => gate.resolve());
  let accounts = 0;
  server.providers.getAccountStatus = async () => {
    accounts++;
    return { signedIn: false, mode: 'byok', connectorInstalled: false, checkedAt: new Date().toISOString() };
  };
  server.agentRuntime.refreshAgentAccount = async () => {};

  const { project, canvas } = await server.store.createProject({ name: 'Local startup' });
  return { server, project, canvas, browser, gate, amr, dir, accounts: () => accounts };
}

test('a desktop project deep link opens its local canvas while account startup waits for PAC', async t => {
  const fixture = await localStartup(t);
  if (!fixture) return;
  const { server, project, canvas, browser, gate, accounts } = fixture;
  const image = await server.store.importAssetFile(project.id, resolve('examples/short-drama-neon-rain/thumb-1.webp'), {
    filename: 'startup image.webp', kind: 'image',
  });
  const { url } = await server.listen(0, '127.0.0.1');
  const page = await browser.newPage();
  let released = false;
  let pendingReads = 0;
  await page.setRequestInterception(true);
  page.on('request', request => {
    const target = new URL(request.url());
    if (target.origin !== url) return request.abort();
    if (target.searchParams.get('waitForProxy') === '1') pendingReads++;
    if (released && target.pathname.startsWith('/api/') && target.pathname !== '/api/account/status') return request.abort();
    return request.continue();
  });
  await page.goto(url + '/?projectId=' + project.id + '&canvasId=' + canvas.id, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(id => location.pathname.includes(id), { timeout: 15000 }, project.id);
  await page.waitForSelector('.react-flow', { timeout: 15000 });
  const asset = '/api/projects/' + project.id + '/assets/file?path=' + encodeURIComponent(image.relativePath);
  await page.evaluate(src => {
    const img = new Image();
    img.id = 'local-startup';
    img.src = src;
    document.body.append(img);
  }, asset);
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#local-startup')!.naturalWidth > 0, { timeout: 5000 });
  assert.equal(pendingReads, 1, 'only one connection should be held for PAC');
  assert.equal(accounts(), 0);
  const account = page.waitForResponse(res => res.url().includes('/api/account/status'));
  released = true;
  gate.resolve();
  assert.equal((await account).status(), 200);
  assert.ok(accounts() > 0);
});

async function editableProject(t: TestContext, signedIn = false) {
  const fixture = await localStartup(t);
  if (!fixture) return;
  const { server, project, canvas, browser, amr, accounts } = fixture;
  if (signedIn) {
    await mkdir(amr, { recursive: true });
    const profile = { controlKey: 'fixture', user: { id: 'author' } };
    await writeFile(join(amr, 'config.json'), JSON.stringify({ profiles: { prod: profile } }));
  }
  const { node } = await server.store.addNode(project.id, canvas.id, {
    type: 'text', position: { x: 150, y: 150 }, data: { label: 'Opening scene' },
  });
  const { url } = await server.listen(0, '127.0.0.1');
  const endpoint = url + '/api/projects/' + project.id + '/canvases/' + canvas.id;
  const selector = '.react-flow__node[data-id="' + node.id + '"]';
  async function open(fail: boolean, expected = selector, deferHomeUntil?: Promise<void>) {
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    await page.setRequestInterception(true);
    page.on('request', request => {
      const { origin, pathname } = new URL(request.url());
      if (origin !== url || (fail && request.method() === 'PUT' && request.url() === endpoint)) {
        return request.abort();
      }
      if (deferHomeUntil && pathname.startsWith('/assets/HomeShell-') && pathname.endsWith('.js')) {
        return deferHomeUntil.then(() => request.continue());
      }
      return request.continue();
    });
    await page.goto(url + '/?projectId=' + project.id + '&canvasId=' + canvas.id, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(expected, { visible: true });
    return page;
  }
  async function deleteOffline() {
    const page = await open(true);
    const failed = page.waitForRequest(r => r.method() === 'PUT' && r.url() === endpoint && !JSON.parse(r.postData()!).nodes.length);
    await page.locator(selector + ' .otv-node-eyebrow-title').click();
    await page.keyboard.press('Delete');
    await failed;
    assert.equal(accounts(), 0);
    return page;
  }
  return { ...fixture, url, open, endpoint, selector, deleteOffline };
}

test('a failed edit survives renderer loss before PAC and account startup finish', async t => {
  const fixture = await editableProject(t);
  if (!fixture) return;
  const { server, project, canvas, gate, open, endpoint, deleteOffline } = fixture;
  const page = await deleteOffline();
  await page.close({ runBeforeUnload: false });
  assert.equal((await server.store.getCanvas(project.id, canvas.id)).nodes.length, 1);

  gate.resolve();
  const reopened = await open(false);
  const restore = '[data-testid="canvas-draft-restore"]';
  await reopened.waitForSelector(restore);
  const saved = reopened.waitForResponse(r => r.url() === endpoint && r.request().method() === 'PUT' && r.ok());
  await reopened.locator(restore).click();
  await saved;
  assert.equal((await server.store.getCanvas(project.id, canvas.id)).nodes.length, 0);
});

test('an implicit workspace keeps the canvas visible but read-only until account startup finishes', async t => {
  const fixture = await editableProject(t, true);
  if (!fixture) return;
  const { server, gate, open, endpoint, selector } = fixture;
  server.providers.getAccountStatus = async () => ({
    signedIn: true, mode: 'opendesign', userId: 'author', workspaceId: 'team',
    connectorInstalled: false, checkedAt: new Date().toISOString(),
  });
  const page = await open(false);
  const notice = '[data-testid="canvas-draft-checking"]';
  await page.waitForSelector(notice);
  const bar = await page.$('[data-testid="canvas-sub-bar"]');
  assert.ok(bar);
  assert.ok(await bar.evaluate(el => el.hasAttribute('inert')));
  const top = await page.$eval('.otv-workspace', el => el.getBoundingClientRect().top);
  const shortcuts = await page.evaluate(() => ['z', 'y', '0', '1'].map(key =>
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }))));
  assert.deepEqual(shortcuts, [true, true, true, true]);
  assert.ok(await page.$eval(selector, el => Boolean(el.closest('[inert]'))));
  // The canvas is inert here, so the click goes to what lies behind it.
  await page.click(selector + ' .otv-node-eyebrow-title', { checkCoverage: false });
  await page.keyboard.press('Delete');
  assert.ok(await page.$(selector));
  gate.resolve();
  await page.waitForSelector(notice, { hidden: true });
  assert.ok(await bar.evaluate(el => el.isConnected && !el.hasAttribute('inert')));
  assert.equal(await page.$eval('.otv-workspace', el => el.getBoundingClientRect().top), top);
  const saved = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'PUT' && r.ok());
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.keyboard.press('Delete');
  await saved;
});

test('a startup draft is keyed to the locally selected account and workspace before PAC', async t => {
  const fixture = await editableProject(t, true);
  if (!fixture) return;
  const { project, canvas, gate, open, deleteOffline, dir, server } = fixture;
  await writeFile(join(dir, 'config.json'), JSON.stringify({ openDesignWorkspaceByUser: { author: 'team' } }));
  const page = await deleteOffline();
  const keys = await page.evaluate(draftKeys);
  assert.deepEqual(keys.map(key => key.slice(0, 4)), [[JSON.stringify(['author', 'team']), project.rootDir, project.id, canvas.id]]);
  await page.close({ runBeforeUnload: false });
  gate.resolve();
  server.providers.getAccountStatus = async () => ({
    signedIn: true, mode: 'opendesign', userId: 'author', workspaceId: 'team',
    connectorInstalled: false, checkedAt: new Date().toISOString(),
  });
  const reopened = await open(false);
  await reopened.waitForSelector('[data-testid="canvas-draft-restore"]');
});

async function draftKeys() {
  const db = await new Promise<IDBDatabase>(resolve => {
    const req = indexedDB.open('opentv-canvas-drafts');
    req.onsuccess = () => resolve(req.result);
  });
  const keys = db.transaction('drafts').objectStore('drafts').getAllKeys();
  db.close();
  return new Promise<string[][]>(resolve => { keys.onsuccess = () => resolve(keys.result as string[][]); });
}

test('reopening retires a pre-PAC draft when the deletion reached disk without an ACK', async t => {
  const fixture = await editableProject(t);
  if (!fixture) return;
  const { server, project, canvas, gate, open, deleteOffline } = fixture;
  const page = await deleteOffline();
  assert.equal((await page.evaluate(draftKeys)).length, 1);
  await page.close({ runBeforeUnload: false });
  await server.store.updateCanvas(project.id, canvas.id, { nodes: [] });
  gate.resolve();
  const reopened = await open(false, '.react-flow');
  await reopened.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open('opentv-canvas-drafts');
      req.onsuccess = () => resolve(req.result);
    });
    const count = db.transaction('drafts').objectStore('drafts').count();
    db.close();
    return new Promise<boolean>(resolve => { count.onsuccess = () => resolve(count.result === 0); });
  });
  assert.equal(await reopened.$('[data-testid="canvas-draft-restore"]'), null);
});

test('an unreadable local account cannot give its draft to a signed-out user', async t => {
  const fixture = await editableProject(t, true);
  if (!fixture) return;
  const { amr, open, selector, gate } = fixture;
  await writeFile(join(amr, 'config.json'), '{');
  const page = await open(false);
  await page.waitForSelector('[data-testid="canvas-draft-checking"]');
  assert.ok(await page.$eval(selector, el => Boolean(el.closest('[inert]'))));
  gate.resolve();
});

test('a home project created during account startup can edit and back up immediately', async t => {
  const fixture = await localStartup(t);
  if (!fixture) return;
  const { server, browser, gate } = fixture;
  const account = Promise.withResolvers<void>();
  t.after(() => account.resolve());
  const status = server.providers.getAccountStatus;
  server.providers.getAccountStatus = async () => { await account.promise; return status(); };
  gate.resolve();
  const { url } = await server.listen(0, '127.0.0.1');
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', req => new URL(req.url()).origin !== url || req.method() === 'PUT' ? req.abort() : req.continue());
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="new-canvas-card"]').click();
  await page.waitForSelector('.react-flow');
  assert.equal(await page.$('.otv-workspace[inert]'), null);
  const save = page.waitForRequest(req => req.method() === 'PUT' && req.url().includes('/canvases/'));
  await page.locator('.otv-rail-sep + .otv-rail-btn').click();
  await page.locator('.otv-menu-node-item').click();
  await save;
  assert.deepEqual((await page.evaluate(draftKeys)).map(key => key[0]), ['local']);
  account.resolve();
});

test('home restores only the local account draft and creates a canvas before PAC', async t => {
  const fixture = await localStartup(t);
  if (!fixture) return;
  const { server, browser, dir, amr, accounts } = fixture;
  await writeFile(join(dir, 'config.json'), JSON.stringify({ openDesignWorkspaceByUser: { author: 'team' } }));
  await mkdir(amr, { recursive: true });
  const saveProfile = (profiles: object) => writeFile(join(amr, 'config.json'), JSON.stringify({ profiles }));
  const { url } = await server.listen(0, '127.0.0.1');
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  await page.setRequestInterception(true);
  page.on('request', req => new URL(req.url()).origin !== url ? req.abort() : req.continue());
  async function openHome(expected: string) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const input = await page.waitForSelector('[data-testid="home-composer-input"][data-draft-ready="true"]');
    assert.equal(await input!.evaluate(el => (el as HTMLTextAreaElement).value), expected);
    return input!;
  }
  await (await openHome('')).type('signed-out draft');
  await openHome('signed-out draft');
  await saveProfile({ prod: { controlKey: 'fixture', user: { id: 'author' } } });
  await (await openHome('')).type('signed-in draft');
  await openHome('signed-in draft');
  await saveProfile({});
  await openHome('signed-out draft');
  await page.locator('[data-testid="new-canvas-card"]').click();
  await page.waitForSelector('.otv-workspace:not([inert]) .react-flow');
  assert.equal(accounts(), 0);
});

for (const optOut of [false, true]) {
  test(`projects created before PAC ${optOut ? 'send nothing after a telemetry opt-out' : 'hold telemetry until the proxy is known'}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-telemetry-'));
    const configPath = join(dir, 'config.json');
    const gate = Promise.withResolvers<void>();
    const sent: string[] = [];
    const server = await createServer({
      projectsDir: join(dir, 'projects'), configPath, templatesPath: join(dir, 'templates.json'),
      initialProxy: gate.promise, enableWatcher: false, writeRuntimeState: false, prismCatalog: { env: 'off' },
      tracking: {
        spmA: 99, endpoint: 'http://127.0.0.1:9', environment: 'test', batchSize: 1, forceAllowInTests: true,
        fetch: async (_url, init) => { sent.push(String(init?.body)); return Response.json({ ok: true }); },
      },
    });
    t.after(async () => { gate.resolve(); await server.close(); });
    const post = (route: string, body: object) => server.app.request('/api' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await post('/projects', { name: 'Before PAC' })).status, 201);
    assert.equal((await post('/projects/link', { rootDir: join(dir, 'linked') })).status, 201);
    let answered = false;
    const account = Promise.resolve(server.app.request('/api/account/status')).then(() => { answered = true; });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(answered, false);
    assert.equal(sent.length, 0);
    if (optOut) await writeFile(configPath, JSON.stringify({ settings: { telemetryEnabled: false } }));
    gate.resolve();
    await account;
    if (optOut) {
      await server.tracker.flush(500);
      assert.equal(sent.length, 0);
    } else await t.waitFor(() => assert.ok(sent.some(body => body.includes('work_created'))), { timeout: 5000 });
  });
}

test('a restored Home draft submitted before PAC opens one project for the resolved account', async t => {
  const fixture = await localStartup(t);
  if (!fixture) return;
  const { server, browser, dir, amr, gate } = fixture;
  await writeFile(join(dir, 'config.json'), JSON.stringify({ openDesignWorkspaceByUser: { author: 'team' } }));
  await mkdir(amr, { recursive: true });
  const profile = { controlKey: 'fixture', user: { id: 'author' } };
  await writeFile(join(amr, 'config.json'), JSON.stringify({ profiles: { prod: profile } }));
  server.providers.getAccountStatus = async () => ({
    signedIn: true, mode: 'opendesign', userId: 'author', workspaceId: 'team',
    connectorInstalled: false, checkedAt: new Date().toISOString(),
  });
  const { url } = await server.listen(0, '127.0.0.1');
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  await page.setRequestInterception(true);
  page.on('request', req => new URL(req.url()).origin !== url ? req.abort() : req.continue());
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const input = await page.waitForSelector('[data-testid="home-composer-input"][data-draft-ready="true"]');
  await input!.type('Early prompt');
  const before = (await server.store.listProjects()).length;
  await page.locator('[data-testid="home-composer-launch"]').click();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await server.store.listProjects()).length, before);
  gate.resolve();
  await page.waitForSelector('.otv-workspace .react-flow');
  assert.equal((await server.store.listProjects()).length, before + 1);
});

test('quick account resolution never flashes a read-only message for an implicit workspace', async t => {
  const fixture = await editableProject(t, true);
  if (!fixture) return;
  const { server, project, canvas, browser, gate, url } = fixture;
  server.providers.getAccountStatus = async () => ({
    signedIn: true, mode: 'opendesign', userId: 'author', workspaceId: 'team',
    connectorInstalled: false, checkedAt: new Date().toISOString(),
  });
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  const workspace = Promise.withResolvers<void>();
  let requested = false;
  page.on('request', async req => {
    const { origin, pathname } = new URL(req.url());
    if (origin !== url) return req.abort();
    if (pathname.startsWith('/assets/WorkspaceLayout-') && pathname.endsWith('.js')) {
      requested = true;
      await workspace.promise;
    }
    return req.continue();
  });
  await page.evaluateOnNewDocument(() => {
    // Keep the 300 ms notice clock independent of lazy chunk loading and the PAC round trip.
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    const pending = new Map<number, () => void>();
    let id = 0;
    window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms !== 300 || typeof fn !== 'function') return schedule(fn, ms, ...args);
      pending.set(--id, () => fn(...args));
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = (handle) => {
      if (typeof handle !== 'number' || !pending.delete(handle)) cancel(handle);
    };
    Reflect.set(window, 'noticeTimers', pending);
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="canvas-draft-checking"]')) document.body.dataset.flashed = 'yes';
    }).observe(document, { childList: true, subtree: true });
  });
  try {
    await page.goto(url + '/?projectId=' + project.id + '&canvasId=' + canvas.id, { waitUntil: 'domcontentloaded' });
    await t.waitFor(() => assert.ok(requested), { timeout: 15_000 });
    assert.equal(await page.evaluate(() => Reflect.get(window, 'noticeTimers').size), 0);
  } finally {
    workspace.resolve();
  }
  await page.waitForSelector('.otv-workspace[inert]');
  await page.waitForFunction(() => Reflect.get(window, 'noticeTimers').size > 0);
  gate.resolve();
  await page.waitForSelector('.otv-workspace:not([inert]) .react-flow');
  await page.waitForFunction(() => Reflect.get(window, 'noticeTimers').size === 0);
  assert.equal(await page.evaluate(() => document.body.dataset.flashed), undefined);
});

test('voice actions cannot select or change canvas nodes while draft ownership is pending', async t => {
  const fixture = await editableProject(t, true);
  if (!fixture) return;
  const { gate, open, selector, endpoint } = fixture;
  const page = await open(false);
  await page.waitForSelector('[data-testid="canvas-draft-checking"]');
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/voice-companion/turn')
      ? Promise.resolve(Response.json({
        turnComplete: true, reply: 'Test plan', actions: [
          { type: 'canvas.focusNode', nodeIndex: 0 },
          { type: 'canvas.updateNodePrompt', prompt: 'Test edit' },
          { type: 'canvas.addNode', nodeType: 'text' },
        ],
      }))
      : original(input, init);
  });
  await page.waitForSelector('.otv-sk-mini-orb');
  await page.$eval('.otv-sk-mini-orb', el => (el as HTMLElement).click());
  await page.waitForSelector('.otv-sk-pill-main');
  await page.$eval('.otv-sk-pill-main', el => (el as HTMLElement).click());
  const command = async () => {
    await page.locator('.otv-vc-input-row input').fill('Test command');
    await page.locator('.otv-vc-input-row button').click();
  };
  await command();
  await page.waitForSelector('.otv-vc-log .otv-vc-action-tag');
  assert.equal(await page.$(selector + '.selected'), null);
  assert.equal((await page.$$('.react-flow__node')).length, 1);
  gate.resolve();
  await page.waitForSelector('.otv-workspace:not([inert])');
  const saved = page.waitForRequest(r => r.method() === 'PUT' && r.url() === endpoint && JSON.parse(r.postData()!).nodes.length === 2);
  await command();
  await saved;
});

test('a stalled local identity read leaves the canvas visible and protected', async t => {
  const fixture = await editableProject(t);
  if (!fixture) return;
  const { server, open, selector, gate } = fixture;
  const pending = Promise.withResolvers<string>();
  t.after(() => pending.resolve('local'));
  // Mount the lazy home shell after openProject has started, while the local identity read is pending.
  const started = Promise.withResolvers<void>();
  server.providers.getCanvasDraftScope = () => {
    started.resolve();
    return pending.promise;
  };
  const page = await open(false, selector, started.promise);
  assert.ok(await page.$eval(selector, el => Boolean(el.closest('[inert]'))));
  pending.resolve('local');
  gate.resolve();
  await page.waitForSelector('.otv-workspace:not([inert])');
});

test('only a real change of home tab supersedes a pending deep link', async t => {
  const { store, api } = await loadUi(t);
  const project = { id: 'p', activeCanvasId: 'a' };
  const result = { project, activeCanvas: canvasFixture() };
  store.setState({ refreshProjectAssets: async () => {}, loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {} });
  const { openProject, syncHomeRoute } = store.getState();
  const read = Promise.withResolvers<typeof result>();
  api.getProject = () => read.promise;
  const opening = openProject(project.id);
  syncHomeRoute('home');
  read.resolve(result);
  assert.equal((await opening).ok, true);
  assert.equal(store.getState().activeProjectId, project.id);

  syncHomeRoute('home');
  const next = openProject(project.id);
  syncHomeRoute('projects');
  assert.equal((await next).stale, true);
  assert.equal(store.getState().activeProjectId, null);
  assert.equal(store.getState().homeTab, 'projects');
});
