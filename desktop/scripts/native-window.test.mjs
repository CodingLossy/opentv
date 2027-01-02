import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

export function nativeWindowMocks(startup, sender, setApplicationMenu) {
  return {
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getDisplayMatching: () => ({ workArea: startup.display ?? { x: 0, y: 0, width: 1600, height: 1000 } }),
    },
    Menu: { buildFromTemplate: items => Object.assign(items, { popup() { sender.popup = items; } }), setApplicationMenu },
  };
}

export function nativeWindowTests(desktopFixture) {
  const tick = () => new Promise(resolve => setImmediate(resolve));

  test('local exports use the current Save As title without overriding the suggested filename', async t => {
    const { event: { sender }, window, setSystemLocale } = await desktopFixture(t, 'win32', false);
    const source = 'http://localhost/api/projects/id/assets/file?path=assets%2Fvideos%2Ffinal-123.mp4';
    const titles = [];
    function download(url, owner = sender) {
      sender.session.emit('will-download', {}, {
        getURL: () => url,
        setSaveDialogOptions(options) {
          assert.deepEqual(Object.keys(options), ['title']);
          titles.push(options.title);
        },
      }, owner);
    }
    download(source);
    setSystemLocale('zh-CN');
    download(source);
    download(source, {});
    download(source.replace('localhost', 'example.invalid'));
    sender.mainFrame.url = 'https://example.invalid';
    download(source);
    assert.deepEqual(titles, ['Save As', '另存为']);
    window.emit('closed');
    assert.equal(sender.session.listenerCount('will-download'), 0);
  });

  test('first window import coalesces activation and text menu loading ignores blank or stale targets', async t => {
    const loads = [];
    const warnings = [];
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', {
      console: { warn: message => warnings.push(message) },
      loadModule(id, electron) {
        if (id === './nativeWindow.ts') electron.app.emit('activate');
        if (id === './textMenu.ts' && loads.includes(id)) throw new Error('missing chunk');
        if (id === './nativeWindow.ts' || id === './textMenu.ts') loads.push(id);
      },
    });
    assert.deepEqual(loads, ['./nativeWindow.ts']);
    assert.equal(f.splashes.length, 1);
    const sender = f.event.sender;
    sender.emit('context-menu', {}, {});
    await tick();
    assert.equal(loads.length, 1);
    sender.emit('context-menu', {}, { selectionText: 'text', editFlags: { canCopy: true } });
    sender.mainFrame.url = 'https://example.invalid/';
    await tick();
    assert.equal(sender.popup, undefined);
    assert.deepEqual(loads, ['./nativeWindow.ts', './textMenu.ts']);
    sender.mainFrame.url = 'http://localhost/projects/one';
    sender.emit('context-menu', {}, { selectionText: 'text', editFlags: { canCopy: true } });
    await tick();
    assert.deepEqual(warnings, ['Desktop text menu unavailable']);
    assert.equal(sender.popup, undefined);
  });

  test('a missing window module reaches the normal bounded startup failure handler', async t => {
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', {
      missingWindowModule: true,
      loadModule(id) { if (id === './nativeWindow.ts') throw new Error('missing chunk'); },
    });
    assert.equal(f.window, undefined);
    assert.equal(f.splashes.length, 0);
    assert.deepEqual(f.healthEvents.map(event => event.outcome), ['failure']);
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    assert.equal(f.dialogs.length, 1);
    assert.match(f.dialogs[0].detail, /Incident ID/);
  });

  test('a newer canvas click supersedes the pending text menu', async t => {
    const { event: { sender } } = await desktopFixture(t, 'linux', false, 'silent');
    sender.emit('context-menu', {}, { selectionText: 'text', editFlags: { canCopy: true } });
    sender.emit('context-menu', {}, {});
    await tick();
    assert.equal(sender.popup, undefined);
  });

  test('activity loads on first job, replays a burst in order and handles a failed import', async t => {
    let spawn;
    let loads = 0;
    const warnings = [];
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', {
      onSpawn: callback => { spawn = callback; },
      console: { warn: message => warnings.push(message) },
      loadModule(id, electron) {
        if (id !== './taskActivity.ts') return;
        if (++loads > 1) throw new Error('missing chunk');
        electron.powerSaveBlocker = { start: () => 1, stop() {} };
      },
    });
    const child = Object.assign(new EventEmitter(), { connected: true });
    const send = (status, progress) => child.emit('message', { type: 'opentv:activity', id: 'one', status, progress });
    spawn(child);
    child.emit('message', { type: 'opentv:ready' });
    await tick();
    assert.equal(loads, 0);
    const bars = [];
    f.window.setProgressBar = value => bars.push(value);
    send('running', 20);
    send('running', 60);
    send('cancelled', 60);
    await tick();
    assert.equal(loads, 1);
    assert.deepEqual(bars, [0.2, 0.6, -1]);
    child.emit('disconnect');
    spawn(child);
    send('running', 10);
    await tick();
    assert.deepEqual(warnings, ['Desktop task monitoring unavailable']);
    assert.equal(child.listenerCount('message'), 0);
  });

  test('native window restores normal bounds and maximization across display changes and upgrades', async t => {
    const launch = opts => desktopFixture(t, 'win32', false, 'silent', {}, 'system', opts);
    const { window, home } = await launch({});
    assert.equal(window.options.width, 1440);
    window.bounds = { x: -1300, y: 30, width: 1200, height: 800 };
    window.maximize();
    window.close();
    const next = await launch({ previousHome: home, display: { x: -1500, y: 0, width: 1500, height: 950 } });
    for (const [key, value] of Object.entries(window.bounds)) assert.equal(next.window.options[key], value);
    assert.equal(next.window.isMaximized(), true);
    const smaller = await launch({ previousHome: home, display: { x: 0, y: 0, width: 1024, height: 720 } });
    assert.equal(smaller.window.options.x, 0);
    assert.equal(smaller.window.options.width, 1024);
    assert.equal(smaller.window.options.height, 720);
    await writeFile(path.join(home, 'appData', 'OpenTV', 'window-state.json'), '{');
    assert.equal((await launch({ previousHome: home })).window.options.width, 1440);
  });

  test('an approved Mac close clears application-wide Dock progress before destruction', async t => {
    const { window } = await desktopFixture(t, 'darwin', false, 'silent');
    window.setProgressBar(0.7);
    const closed = new Promise(resolve => window.once('closed', resolve));
    window.close();
    await closed;
    assert.equal(window.progress, -1);
  });

  test('a display reporting placeholder dimensions cannot collapse the window', async () => {
    const { restoreWindow } = await import('../src/windowState.ts');
    const { bounds } = restoreWindow('', { getPrimaryDisplay: () => ({ workArea: { width: 1, height: 1, x: 0, y: 0 } }) });
    assert.equal(bounds.width, 1440);
    assert.equal(bounds.height, 920);
  });

  test('native text menu leaves blank canvas alone and respects selection and edit flags', async t => {
    const { window, event: { sender } } = await desktopFixture(t, 'linux', false, 'silent');
    assert.equal(window.options.webPreferences.spellcheck, true);
    const show = async props => {
      sender.emit('context-menu', {}, { editFlags: { canCopy: true, canPaste: false }, ...props });
      await tick();
    };
    await show({});
    assert.equal(sender.popup, undefined);
    await show({ selectionText: 'text' });
    assert.equal(sender.popup.length, 1);
    assert.equal(sender.popup[0].role, 'copy');
    await show({ isEditable: true, misspelledWord: 'helo', dictionarySuggestions: ['hello'] });
    assert.equal(sender.popup.find(item => item.role === 'paste').enabled, false);
    sender.popup.find(item => item.label === 'hello').click();
    assert.equal(sender.replacement, 'hello');
  });

  test('Windows and Linux page zoom leave AltGr text input and canvas shortcuts alone', async t => {
    for (const platform of ['win32', 'linux']) {
      const { menu } = await desktopFixture(t, platform, false, 'silent');
      const shortcuts = ['zoomIn', 'zoomOut', 'resetZoom'].map(role =>
        menu.flatMap(item => item.submenu ?? []).find(item => item.role === role).accelerator);
      assert.equal(new Set(shortcuts).size, 3);
      for (const shortcut of shortcuts) assert.match(shortcut, /^Ctrl\+F\d+$/);
    }
  });

  test('pinch zoom waits for the main frame and reapplies after reload', async t => {
    const { event: { sender } } = await desktopFixture(t, 'darwin', false, 'silent');
    const { mock } = sender.setVisualZoomLevelLimits;
    assert.equal(mock.callCount(), 0);
    sender.emit('did-finish-load');
    sender.emit('did-finish-load');
    assert.deepEqual(mock.calls.map(call => [...call.arguments]), [[1, 3], [1, 3]]);
  });

  test('external kills restore the route twice, then closing recovery dismisses the dead window without saving', async t => {
    const f = await desktopFixture(t, 'darwin', false);
    f.window.emit('ready-to-show');
    const killed = () => f.window.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 });
    for (let count = 1; count <= 3; count++) {
      killed();
      await tick();
      assert.equal(f.navigations.length, Math.min(1 + count, 3));
      assert.equal(f.pages.length, count === 3 ? 1 : 0);
    }
    assert.deepEqual(f.navigations.slice(1), Array(2).fill('http://localhost/projects/one'));
    assert.match(decodeURIComponent(f.pages[0].url), /killed · /);
    const contents = f.pages[0].webContents;
    assert.equal(contents.setVisualZoomLevelLimits.mock.callCount(), 0);
    contents.emit('did-finish-load');
    assert.deepEqual([...contents.setVisualZoomLevelLimits.mock.calls[0].arguments], [1, 3]);
    const closed = once(f.window, 'closed');
    f.pages[0].close();
    await closed;
    assert.ok(f.window.isDestroyed());
    assert.deepEqual(f.dialogs, []);
    assert.deepEqual(f.actions, []);
  });

  test('closing before load leaves pinch zoom unset', async t => {
    const { window, event: { sender } } = await desktopFixture(t, 'darwin', false, 'silent');
    const closed = once(window, 'closed');
    window.close();
    await closed;
    sender.emit('did-finish-load');
    assert.equal(sender.setVisualZoomLevelLimits.mock.callCount(), 0);
  });

  test('native page zoom has keyboard commands separate from canvas shortcuts', async t => {
    const { menu } = await desktopFixture(t, 'darwin', false, 'silent');
    for (const role of ['zoomIn', 'zoomOut', 'resetZoom']) {
      assert.match(menu.flatMap(item => item.submenu ?? []).find(item => item.role === role).accelerator, /Alt/);
    }
  });

  for (const state of ['failed', 'exited', 'pending']) {
    test('Mac reopen after closing the splash shares or retries a ' + state + ' boot', async t => {
      const sidecar = Promise.withResolvers();
      const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { sidecar, exited: state === 'exited' });
      const closed = once(f.window, 'closed');
      f.window.close();
      await closed;
      assert.deepEqual(f.actions, []);
      assert.deepEqual(f.dialogs, []);
      if (state === 'failed') sidecar.reject(new Error('first boot failed'));
      if (state === 'exited') sidecar.resolve({ appUrl: 'http://old', managed: true });
      await new Promise(resolve => setImmediate(resolve));
      f.app.emit('activate');
      if (state === 'pending') sidecar.resolve({ appUrl: 'http://localhost', managed: true });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.starts, state === 'pending' ? 1 : 2);
      assert.deepEqual(f.navigations, ['http://localhost/']);
      assert.deepEqual(f.errors, []);
    });
  }
}
