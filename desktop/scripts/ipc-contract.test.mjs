import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { z } from 'zod';
import { updateTempDir } from './update-fixtures.mjs';

// Run the real preload and main in the same Electron fixture as the update tests.
// Keep the expected wire vocabulary independent of both implementations.
export function registerIpcContracts(desktopFixture) {
  test('desktop resolves the saved projects directory before starting the sidecar and exposing app info', async t => {
    const home = await updateTempDir(t, 'projects profile ');
    const projects = join(home, 'project library');
    await writeFile(join(home, 'projects-location.json'), JSON.stringify({
      schemaVersion: 1, revision: 2, active: { path: projects }, knownRoots: [],
    }));
    const { bridge, sidecarDir, result } = await desktopFixture(t, 'win32', false, 'show', { OPENTV_HOME: home });
    result.resolve({ isUpdateAvailable: false });
    assert.equal(sidecarDir, projects);
    assert.equal((await bridge.getAppInfo()).projectsDir, projects);
    assert.deepEqual(await readdir(home), ['projects-location.json']);
  });

  test('media save opens the destination before downloading and preserves existing files on failure', async t => {
    const { home, bridge, electron } = await desktopFixture(t, process.platform, false);
    electron.app.setPath('downloads', home);
    const folder = join(home, 'Save As');
    const filePath = join(folder, 'cut.mp4');
    electron.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    const save = () => bridge.saveMedia('/api/projects/id/assets/file?path=cut.mp4', 'Cut');
    let statusCode = 503;
    const get = t.mock.method(http, 'get', (_url, _options, respond) => {
      respond(Object.assign(Readable.from(['new cut']), { statusCode, headers: { 'content-type': 'video/mp4' } }));
      return { setTimeout() {}, on() {} };
    });
    assert.equal(await save(), false);
    assert.equal(get.mock.callCount(), 0);
    await mkdir(folder);
    await writeFile(filePath, 'old cut');
    assert.equal(await save(), false);
    assert.equal(get.mock.callCount(), 1);
    assert.equal(await readFile(filePath, 'utf8'), 'old cut');
    assert.deepEqual(await readdir(folder), ['cut.mp4']);
    statusCode = 200;
    assert.equal(await save(), 'cut.mp4');
    assert.equal(await readFile(filePath, 'utf8'), 'new cut');
    assert.deepEqual(await readdir(folder), ['cut.mp4']);
  });

  test('Windows media save still offers a filename when Downloads is unavailable', async t => {
    const { app, bridge, electron } = await desktopFixture(t, 'win32', false);
    const downloads = 'D:\\User Files\\Downloads';
    const paths = [];
    electron.dialog.showSaveDialog = async (_, options) => {
      paths.push(options.defaultPath);
      return { canceled: true };
    };
    const source = '/api/projects/id/assets/file?path=assets%2Fcut.mp4';
    const getPath = app.getPath.bind(app);
    let available = true;
    app.getPath = key => {
      if (key !== 'downloads') return getPath(key);
      if (!available) throw new Error("Failed to get 'downloads' path");
      return downloads;
    };
    assert.equal(await bridge.saveMedia(source, 'Cut:1'), null);
    available = false;
    assert.equal(await bridge.saveMedia(source, 'Cut:1'), null);
    assert.deepEqual(paths, [downloads + '\\Cut_1.mp4', 'Cut_1.mp4']);
  });

  test('desktop IPC has no path opener and only accepts the app main frame', async t => {
    const { handlers, event, bridge } = await desktopFixture(t, 'linux', false);
    assert.equal(handlers.has('opentv:open-path'), false);
    assert.equal(bridge.openPath, undefined);
    event.sender.emit('did-navigate', {}, event.senderFrame.url);
    async function assertDenied(caller) {
      for (const [channel, handler] of handlers) {
        // Draft clients require an explicit failure to retry local writes.
        if (channel === 'opentv:canvas-drafts') await assert.rejects(handler(caller), /Untrusted canvas draft caller/);
        else assert.equal(handler(caller), undefined, channel);
      }
    }
    await assertDenied({ ...event, sender: {} });
    await assertDenied({ ...event, senderFrame: { ...event.senderFrame } });
    await assertDenied({ ...event, senderFrame: null });
    const credentialed = new URL(event.senderFrame.url);
    credentialed.username = 'untrusted';
    for (const url of [credentialed.href, 'https://recovery.invalid/export', 'http://localhost:9999', 'https://other.example', 'about:blank', 'file:///etc/passwd', 'app://localhost']) {
      event.senderFrame.url = url;
      await assertDenied(event);
    }
  });

  const permissions = {
    supported: false, accessibility: false, screenCapture: false, microphone: false, appPath: null,
  };
  const projectsDir = 'C:\\Open TV\\\u9879\u76ee';
  const calls = [
    ['getAppInfo', 'get-app-info', [], {
      isDesktop: true, platform: 'linux', arch: 'x64', appVersion: '0.1.0', isPackaged: true,
      electronVersion: '', chromeVersion: '', nodeVersion: '', projectsDir,
    }],
    ['getTrackingContext', 'tracking-context', []],
    ['canvasDrafts', 'canvas-drafts', [{ action: 'list', scope: 'local' }], { keys: [] }],
    ['selectFolder', 'select-folder', [], null],
    ['saveMedia', 'save-media', ['https://example.org/video.mp4', 'Video'], false],
    ['setLocale', 'set-locale', ['ja-JP']],
    ['setTheme', 'set-theme', ['dark', 'system']],
    ['openExternal', 'open-external', ['https://example.org/'], { ok: true }],
    ['openExternal', 'open-external', ['file:///private'], { ok: false, error: 'Unsupported external URL protocol' }],
    ['getNativePermissions', 'get-native-permissions', [], permissions],
    ['captureWindow', 'capture-window', [], 'data:image/jpeg;base64,AQID'],
    ['updateCursorOverlay', 'cursor-overlay', [{ action: 'hide' }]],
    ['openPermissionGuide', 'open-permission-guide', ['screen', 'en-US'], permissions],
    ['closePermissionGuide', 'close-permission-guide', [true]],
    ['exportDiagnostics', 'export-diagnostics', [{ version: '0.1.0' }]],
    ['openLogsDir', 'open-logs-dir', []],
    ['rendererError', 'renderer-error', ['unhandled_rejection', { name: 'Error' }]],
    ['checkForUpdates', 'check-for-updates', []],
    ['updateReadyAction', 'update-ready-action', ['shown', '0.1.1', 'banner']],
    ['windowMinimize', 'window-minimize', []],
    ['windowToggleMaximize', 'window-toggle-maximize', []],
    ['relaunchApp', 'relaunch-app', [], true],
    ['windowClose', 'window-close', []],
  ];

  for (const testApi of [false, true]) {
    test('IPC contract for ' + (testApi ? 'candidate' : 'stable') + ' builds', async t => {
      const dom = new EventTarget();
      const f = await desktopFixture(t, 'linux', false, 'silent', { OPENTV_PROJECTS_DIR: projectsDir },
        'system', { dom, testApi, response: 0 });
      const { bridge, electron, handlers, window } = f;
      const { ipcRenderer } = electron;
      assert.equal(bridge.isDesktop, true);
      assert.equal(bridge.platform, 'linux');
      assert.equal(bridge.insetLeft, 0);
      assert.equal(bridge.pageZoom(), 1.25);
      assert.equal(dom.opentvDesktop.selectFolder, bridge.selectFolder);
      f.event.sender.emit('did-navigate', {}, f.event.senderFrame.url);
      const invoke = t.mock.method(ipcRenderer, 'invoke');
      const cases = [...calls];
      if (testApi) cases.unshift(['switchApiEnvironment', 'switch-api-environment', ['prod']]);
      else assert.equal(bridge.switchApiEnvironment, undefined);
      const expected = new Set(['storage', 'update-ready-state', ...cases.map(([, name]) => name)]);
      assert.deepEqual([...handlers.keys()].sort(), [...expected].map(name => 'opentv:' + name).sort());
      const methods = new Set([...cases.map(([name]) => name), 'storage', 'startAppDrag', 'pageZoom',
        'subscribeUpdateReady', 'subscribeUpdateStatus', 'subscribeUpdateChecking', 'subscribeMenuActions']);
      assert.deepEqual(Object.keys(bridge).filter(k => typeof bridge[k] === 'function').sort(), [...methods].sort());

      // Stub only the native surfaces used by the guide, dialogs and window actions.
      window.webContents.capturePage = async () => ({
        isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), toJPEG: () => Buffer.from([1, 2, 3]),
      });
      electron.dialog.showSaveDialog = async () => ({ canceled: true });
      electron.shell.openPath = async () => '';
      electron.screen = { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) };
      electron.BrowserWindow = class extends EventEmitter {
        webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: '' }, setWindowOpenHandler() {}, executeJavaScript: async () => true,
      });
        loadURL(url) { this.webContents.mainFrame.url = url; }
        showInactive() {}
        isDestroyed() { return false; }
        close() { this.emit('closed'); }
      };
      const actions = [];
      const relaunched = Promise.withResolvers();
      electron.app.relaunch = () => { actions.push('relaunch'); relaunched.resolve(); };
      window.minimize = () => { actions.push('minimize'); };
      window.isMaximized = () => false;
      window.maximize = () => { actions.push('maximize'); };
      window.close = () => { actions.push('close'); };
      f.result.resolve({ isUpdateAvailable: false });

      const menu = [], checking = [], ready = [], service = [];
      const stopMenu = bridge.subscribeMenuActions(value => menu.push(value));
      const stopCheck = bridge.subscribeUpdateChecking(value => checking.push(value));
      const stopReady = bridge.subscribeUpdateReady(value => ready.push(value));
      const statuses = [];
      const stopStatus = bridge.subscribeUpdateStatus(value => statuses.push(value));
      window.webContents.send('opentv:update-status', { failure: 'network' });
      stopStatus();
      window.webContents.send('opentv:update-status', null);
      assert.deepEqual(statuses, [null, { failure: 'network' }]);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(ready, [null]);
      const state = { version: '0.1.1', dismissed: false };
      window.webContents.send('opentv:update-ready', state);
      f.menu.flatMap(item => item.submenu).find(item => item.accelerator === 'CmdOrCtrl+N').click();
      for (const channel of ['opentv:service-offline', 'opentv:service-recovered']) {
        dom.addEventListener(channel, e => service.push(e.type));
        window.webContents.send(channel);
      }
      assert.deepEqual(service, ['opentv:service-offline', 'opentv:service-recovered']);
      assert.deepEqual(electron.ipcMain.eventNames(), ['opentv:start-app-drag']);
      const dispatch = t.mock.method(f.permissionGuide, 'handlePermissionIpc');
      electron.ipcMain.emit('opentv:start-app-drag', { ...f.event, senderFrame: { ...f.event.senderFrame } });
      const send = t.mock.method(ipcRenderer, 'send');
      assert.equal(bridge.startAppDrag(), undefined);
      assert.deepEqual(send.mock.calls.map(call => structuredClone(call.arguments)), [['opentv:start-app-drag']]);

      await new Promise(resolve => setImmediate(resolve));
      assert.equal(dispatch.mock.callCount(), 1);
      assert.equal(dispatch.mock.calls[0].arguments[1], 'start-app-drag');
      assert.equal(dispatch.mock.calls[0].arguments[2], f.event);

      const rows = await bridge.storage('scan');
      z.array(z.object({
        group: z.string(), bytes: z.number(), reclaimable: z.number(), available: z.boolean(), partial: z.boolean(),
      })).parse(rows);
      assert.deepEqual(rows.map(row => row.group), ['projects', 'models', 'templates', 'vision', 'logs', 'crashes']);
      for (const [method, , args, result] of cases) {
        const response = bridge[method](...args);
        assert.equal(typeof response.then, 'function', method);
        assert.deepEqual(structuredClone(await response), result, method);
        // The IPC result confirms acceptance. Shutdown completes after the asynchronous drain.
        if (method === 'relaunchApp') await relaunched.promise;
      }
      // Release the draft database before Windows removes the fixture profile.
      f.app.emit('quit');
      assert.deepEqual(invoke.mock.calls.map(call => structuredClone(call.arguments)), [
        ['opentv:update-ready-state'], ['opentv:storage', 'scan', undefined],
        ...cases.map(([, name, args]) => ['opentv:' + name, ...args]),
      ]);
      assert.deepEqual(actions, ['minimize', 'maximize', 'relaunch', 'close']);
      stopMenu();
      stopCheck();
      stopReady();
      window.webContents.send('opentv:menu-action', 'link-folder');
      window.webContents.send('opentv:update-checking', true);
      window.webContents.send('opentv:update-ready', null);
      assert.deepEqual(menu, ['new-project']);
      assert.deepEqual(checking, [false, true, false]);
      assert.deepEqual(ready, [null, state]);
    });
  }
}
