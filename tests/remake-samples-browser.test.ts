import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { creationFailure } from '../web/src/i18n/creation-failure.ts';
import { zhRemakeInput } from '../web/src/i18n/remake-input.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { createServer } from '../server/index.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const markers = ['MOCK_KEY_MARKER', '/fixture/private/input.txt', 'PROMPT_MARKER'];
const failedResponse = {
  status: 500, contentType: 'application/json',
  body: JSON.stringify({ error: markers.join(' '), code: 'UNKNOWN_MARKER' }),
};

async function openStudio(context: TestContext) {
  const executablePath = process.env.CHROME_PATH;
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    context.skip('Requires CHROME_PATH and a built web UI');
    return;
  }
  const home = await mkdtemp(path.join(os.tmpdir(), 'remake-covers-'));
  const fixture = manageOpenDesignFixture(context, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, PATH: '/usr/bin:/bin', OPENTV_TELEMETRY: '0',
    OPENTV_VELA_BIN: path.join(home, 'no-vela'),
  });
  context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const studio = await createServer({
    port: 0, host: '127.0.0.1', webDistDir, enableWatcher: false, writeRuntimeState: false,
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'),
  });
  fixture.trackStudio(studio);
  const { url } = await studio.listen();
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.setCacheEnabled(false);
  return { page, url };
}

test('remake keeps independent source drafts through navigation, failure and successful analysis', async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  page.setDefaultTimeout(8000);
  let succeed = false;
  let knownError = false;
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (request.url().endsWith('/regenerate-suggestions')) return void request.respond(failedResponse);
    if (request.url().endsWith('/api/remake/adapt/analyze')) {
      if (!succeed) return void request.respond(knownError ? {
        ...failedResponse, body: JSON.stringify({ code: 'VIDEO_TOO_LONG', error: markers.join(' ') }),
      } : failedResponse);
      const analysis = {
        id: 'draft-test', sourceKind: 'story', sourceTitle: 'Title', aspectRatio: '9:16',
        characters: [], relationships: [], beats: [], suggestions: [], viralFormula: {},
      };
      return void request.respond({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ analysis }),
      });
    }
    if (request.url().startsWith(url + '/') || request.url().startsWith('data:')) return void request.continue();
    void request.abort();
  });
  const tab = (name: string) => page.locator('::-p-aria(' + name + '[role="tab"])').click();
  const value = (selector: string) => page.$eval(selector, el => (el as HTMLInputElement).value);
  const link = '[data-testid="adapt-link-input"]';
  const title = '.adp-story-title';
  const story = '[data-testid="adapt-story-input"]';
  const submit = '[data-testid="adapt-analyze-btn"]:enabled';
  const body = 'A lighthouse keeper finds a letter from tomorrow.';
  await page.goto(url + '/remake?lang=zh');
  await page.locator(link).fill('share https://example.org/movie');
  await tab('短篇故事');
  await page.locator(title).fill('Title');
  await page.locator(story).fill(body);
  await page.locator('a[href="/assets"]').click();
  await page.waitForFunction(() => location.pathname === '/assets');
  await page.goBack();
  await page.waitForSelector(story);
  assert.equal(await value(title), 'Title');
  assert.equal(await value(story), body);
  await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/remake/adapt/analyze') && res.status() === 500),
    page.click(submit),
  ]);
  await page.waitForSelector(submit);
  await checkFailure(page, creationFailure['zh-CN'].analysis, true);
  for (const locale of locales.slice(1)) {
    await page.goto(url + '/remake?lang=' + locale);
    await page.locator(submit).click();
    await checkFailure(page, creationFailure[locale].analysis, true);
  }
  knownError = true;
  await page.goto(url + '/remake?lang=zh');
  await page.locator(submit).click();
  await checkFailure(page, zhRemakeInput.linkErrors.VIDEO_TOO_LONG, true);
  await page.reload();
  await page.waitForSelector(story);
  assert.equal(await value(story), body);
  assert.equal(await value(title), 'Title');
  await page.click('[data-testid="adapt-clear-draft"]');
  await page.locator('[data-testid="adapt-clear-dialog-cancel"]').click();
  assert.equal(await value(story), body);
  succeed = true;
  await page.click(submit);
  await page.locator('[data-testid="adapt-regenerate-btn"]').click();
  await checkFailure(page, creationFailure['zh-CN'].analysis, false);
  await page.locator('[data-testid="adapt-back-to-hub"]').click();
  await page.waitForSelector(story);
  assert.equal(await value(title), '');
  assert.equal(await value(story), '');
  await tab('视频链接');
  assert.equal(await value(link), 'share https://example.org/movie');
});

test('examples protect user drafts and restore paired story fields', async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  page.setDefaultTimeout(6000);
  const value = (selector: string) => page.$eval(selector, el => (el as HTMLInputElement).value);
  const home = '[data-testid="home-composer-input"]';
  const pills = '.otv-composer-query-pill[aria-pressed]';
  const pill = async (i: number) => {
    await page.waitForSelector(pills);
    await (await page.$$(pills))[i].click();
  };
  const click = (text: string) => page.locator('::-p-text(' + text + ')').click();
  const undo = async () => {
    await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control');
    await page.keyboard.press('z');
    await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control');
  };
  await page.goto(url + '/?lang=zh');
  await pill(0);
  const sample = await value(home);
  assert.ok(sample.length);
  await pill(1);
  assert.notEqual(await value(home), sample);
  await page.locator(home).fill('My draft');
  await pill(0);
  await page.waitForSelector('[role="menu"]');
  await page.keyboard.press('Escape');
  assert.equal(await value(home), 'My draft');
  await pill(0);
  await click('追加到末尾');
  assert.equal(await value(home), 'My draft\n' + sample);
  await click('撤销追加');
  await pill(0);
  await click('替换内容');
  await pill(1);
  await page.focus(home);
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await undo();
  assert.notEqual(await value(home), 'My draft');
  await undo();
  assert.equal(await value(home), 'My draft');
  await page.goto(url + '/remake?lang=zh');
  await page.locator('::-p-aria(短篇故事[role="tab"])').click();
  const title = '.adp-story-title';
  const body = '.adp-story-text';
  await page.locator(title).fill('Title only');
  await pill(0);
  await page.waitForSelector('[data-testid="adapt-example-preview"]');
  await page.keyboard.press('Escape');
  assert.equal(await value(title), 'Title only');
  assert.equal(await value(body), '');
  await page.locator(body).fill('Original story');
  await pill(0);
  await page.locator('[data-testid="adapt-example-preview-confirm"]').click();
  const firstStory = await value(body);
  await pill(1);
  assert.notEqual(await value(body), firstStory);
  assert.ok(await value(body));
  assert.equal(await page.$('::-p-aria(撤销替换[role="button"])'), null);
  await page.focus(body);
  await undo();
  assert.equal(await value(title), 'Title only');
  assert.equal(await value(body), 'Original story');
  await page.reload();
  await page.waitForSelector(title);
  assert.equal(await value(body), 'Original story');
});

test('remake has three sources and previews a paste without any installer or paid analysis', async t => {
  const studio = await openStudio(t);
  if (!studio) return;
  const { page, url } = studio;
  page.setDefaultTimeout(7000);
  const input = '[data-testid="adapt-link-input"]';
  const button = '[data-testid="adapt-analyze-btn"]';
  const actions: string[] = [];
  let samples = 0;
  let charged = '';
  await page.setRequestInterception(true);
  page.on('request', req => {
    const route = req.url().split('/api/remake/')[1];
    const reply = (data: object, status = 200) => req.respond({
      status, body: JSON.stringify(data), contentType: 'application/json',
    });
    if (route === 'samples') samples++;
    if (route === 'adapt/link-tool') actions.push('unexpected-setup');
    if (route === 'adapt/link-preview') {
      actions.push('preview');
      if (req.postData()?.includes('blocked')) return void reply({ code: 'VIDEO_RESTRICTED' }, 422);
      return void reply({ id: 'test-receipt', title: 'First episode', durationSec: 196.952 });
    }
    if (route === 'adapt/analyze') {
      actions.push('analyze');
      charged = req.postData() ?? '';
      return void reply({ code: 'PREVIEW_EXPIRED', error: 'expired' }, 422);
    }
    if (req.url().startsWith(url + '/') || req.url().startsWith('data:')) return void req.continue();
    void req.abort();
  });
  await page.goto(url + '/remake?lang=zh');
  await page.waitForSelector(input);
  assert.deepEqual(await page.$$eval('.adp-composer [role="tab"]', tabs =>
    tabs.map(tab => tab.textContent?.trim())), ['视频链接', '本地视频', '短篇故事']);
  assert.equal(await page.$eval('.adp-composer [role="tab"][aria-selected="true"]', tab => tab.textContent?.trim()), '视频链接');
  assert.equal(await page.$eval('.adp-hub-sub', el => el.textContent?.trim()), '粘贴一条爆款短剧链接，AI 帮你拆解剧情、重构角色，创作属于你的短剧。');
  await page.$eval(input, el => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(el, 'share https://b23.tv/watch');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
  });
  await page.waitForSelector('[data-testid="adapt-link-preview"]');
  assert.match(await page.$eval('[data-testid="adapt-link-preview"]', el => el.textContent), /First episode.*03:17/);
  assert.deepEqual(actions, ['preview']);
  await page.click(button);
  await page.waitForFunction(() => document.body.innerText.includes('视频预览已过期'));
  assert.equal(JSON.parse(charged).previewId, 'test-receipt');
  assert.equal(JSON.parse(charged).videoUrl, 'https://b23.tv/watch');
  await page.locator(input).fill('https://example.org/blocked.mp4');
  await page.click(button);
  await page.waitForFunction(() => document.body.innerText.includes('平台限制访问'));
  assert.deepEqual(actions, ['preview', 'analyze', 'preview']);
  assert.equal(samples, 0);
  assert.equal(await page.$('#adp-samples-title'), null);
});

async function checkFailure(page: import('puppeteer-core').Page, summary: string, hasStatus: boolean) {
  await page.waitForFunction(text => document.body.innerText.includes(text), {}, summary);
  const dom = await page.content();
  for (const marker of [...markers, 'UNKNOWN_MARKER']) assert.ok(!dom.includes(marker), marker);
  if (!hasStatus) {
    assert.equal(await page.$('details'), null);
  } else {
    const details = await page.waitForSelector('details');
    assert.equal(await details?.$eval('div', el => el.textContent), 'HTTP 500');
  }
}

test('Home saves only edits made during the current account lookup, including an early clear', async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  const home = '[data-testid="home-composer-input"]';
  const guest = { signedIn: false };
  const first = { signedIn: true, userId: 'A', workspaceId: 'one' };
  const second = { ...first, workspaceId: 'two' };
  const other = { ...first, userId: 'B' };
  let account = guest;
  const projects = Promise.withResolvers<void>();
  let localScope: string | undefined;
  let gate = Promise.withResolvers<void>();
  const submissions: string[] = [];
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const { pathname, search } = new URL(request.url());
    if (pathname === '/api/projects' && request.method() === 'GET') {
      if (localScope) await projects.promise;
      return request.respond({ contentType: 'application/json', body: JSON.stringify({ projects: [], draftScope: localScope }) });
    }
    if (pathname === '/api/account/status') {
      const body = JSON.stringify({ account });
      if (!search) await gate.promise;
      return request.respond({ contentType: 'application/json', body });
    }
    if (request.method() === 'POST' && pathname.startsWith('/api/projects')) submissions.push(pathname);
    return request.continue();
  });
  const value = () => page.$eval(home, el => (el as HTMLTextAreaElement).value);
  async function open(identity: typeof guest, expected: string, edit?: string, refocus = false) {
    account = identity;
    gate = Promise.withResolvers<void>();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(home + '[data-draft-ready="false"]');
    assert.equal(await value(), '');
    if (edit !== undefined) {
      await page.type(home, 'initial');
      await page.$eval(home, el => (el as HTMLTextAreaElement).select());
      await page.keyboard.press('Backspace');
      if (edit) await page.keyboard.sendCharacter(edit);
      assert.equal(await value(), edit);
    }
    if (refocus) {
      const otherTab = await page.browserContext().newPage();
      await otherTab.bringToFront();
      await context.waitFor(async () => assert.equal(await page.evaluate(() => document.hidden), true));
      await page.bringToFront();
      await page.waitForSelector(home + '[data-draft-ready="true"]');
      assert.equal(await value(), expected);
      await otherTab.close();
    }
    gate.resolve();
    await page.waitForSelector(home + '[data-draft-ready="true"]');
    assert.equal(await value(), expected);
  }
  await open(guest, 'local', 'local');
  await open(guest, 'local');
  await open(guest, 'replacement', 'replacement', true);
  await open(guest, 'replacement');
  await open(guest, '', '', true);
  await open(guest, '');
  await open(guest, 'local', 'local');
  await open(first, 'original', 'original');
  await open(first, 'original');
  await open(second, 'second', 'second');
  await open(other, 'other', 'other');
  await open(first, '', '');
  await open(first, '');
  await open(second, 'second');
  await open(other, 'other');
  await open(guest, 'local');
  // The project list can confirm a workspace after the user has already typed.
  localScope = JSON.stringify([second.userId, second.workspaceId]);
  account = other;
  gate = Promise.withResolvers<void>();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(home + '[data-draft-ready="false"]');
  await page.type(home, 'early');
  projects.resolve();
  await page.waitForSelector(home + '[data-draft-ready="true"]');
  assert.equal(await value(), 'early');
  gate.resolve();
  await context.waitFor(async () => assert.equal(await value(), 'other'));
  localScope = undefined;
  await open(second, 'early');
  assert.deepEqual(submissions, []);
});

test('Home preserves the peer workspace draft when typing during a project list retry', { timeout: 30000 }, async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  const home = '[data-testid="home-composer-input"]';
  const notice = '[data-testid="project-list-notice"]';
  const account = { signedIn: true, userId: 'creator', workspaceId: 'B' };
  const startup = Promise.withResolvers<void>();
  const refreshing = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let switching = false;
  let failList = false;
  const peer = await page.browserContext().newPage();
  await peer.goto(url + '/api/projects');
  await page.bringToFront();
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const { pathname, search } = new URL(request.url());
    const json = (body: unknown) => request.respond({ contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === '/api/projects' && request.method() === 'GET') {
      if (failList) return request.respond(failedResponse);
      return json({ projects: [], draftScope: JSON.stringify([account.userId, account.workspaceId]) });
    }
    if (pathname === '/api/account/status') {
      if (switching && !search) {
        await startup.promise;
        return json({ account: { ...account, workspaceId: 'A' } });
      }
      if (switching) {
        refreshing.resolve();
        await refresh.promise;
      }
      return json({ account });
    }
    return request.continue();
  });
  await page.goto(url);
  await page.waitForSelector(home + '[data-draft-ready="true"]');
  await page.type(home, 'B-original');
  switching = true;
  failList = true;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(notice);
  await page.waitForSelector(home + '[data-draft-ready="false"]');
  await page.type(home, 'early');
  const session = await peer.createCDPSession();
  await session.send('DOMStorage.enable');
  await session.send('DOMStorage.setDOMStorageItem', {
    storageId: { securityOrigin: new URL(url).origin, isLocalStorage: true },
    key: 'opentv.accountChanged', value: 'updated:1',
  });
  await refreshing.promise;
  await page.type(home, ' tail');
  failList = false;
  await page.click(notice + ' button');
  await page.waitForSelector(notice, { hidden: true });
  const value = () => page.$eval(home, el => (el as HTMLTextAreaElement).value);
  // The retry confirmed workspace B, so its draft replaces the text that had no owner.
  assert.equal(await value(), 'B-original');
  await page.$eval(home, el => {
    const input = el as HTMLTextAreaElement;
    input.setSelectionRange(input.value.length, input.value.length);
  });
  await page.type(home, ' more');
  assert.equal(await value(), 'B-original more');
  refresh.resolve();
  startup.resolve();
  await page.waitForSelector(home + '[data-draft-ready="true"]');
  assert.equal(await value(), 'B-original more');
  switching = false;
  await page.reload();
  await page.waitForSelector(home + '[data-draft-ready="true"]');
  assert.equal(await value(), 'B-original more');
});

for (const [signedIn, edit] of [[false, 'edit'], [false, 'clear'], [true, 'edit'], [true, 'clear']] as const) {
  test(`a late ${signedIn ? 'signed-in' : 'signed-out'} Home ${edit} keeps the draft another tab saved`, { timeout: 60000 }, async context => {
    const studio = await openStudio(context);
    if (!studio) return;
    const { page, url } = studio;
    const home = '[data-testid="home-composer-input"]';
    const account = signedIn ? { signedIn, userId: 'creator', workspaceId: 'A' } : { signedIn };
    const peer = await page.browserContext().newPage();
    await peer.setCacheEnabled(false);
    let lookup = Promise.resolve();
    for (const tab of [page, peer]) {
      await tab.setRequestInterception(true);
      tab.on('request', async request => {
        const { pathname } = new URL(request.url());
        const json = (body: unknown) => request.respond({ contentType: 'application/json', body: JSON.stringify(body) });
        if (pathname === '/api/projects' && request.method() === 'GET') return json({ projects: [] });
        if (pathname === '/api/account/status') {
          if (tab === page) await lookup;
          return json({ account });
        }
        return request.continue();
      });
    }
    const value = (tab = page) => tab.$eval(home, el => (el as HTMLTextAreaElement).value);
    // The peer stays in the background, so the late tab never refreshes its account on focus.
    const replace = (tab: typeof page, text: string) => tab.$eval(home, (el, next) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
    await peer.goto(url);
    await peer.waitForSelector(home + '[data-draft-ready="true"]');
    await page.bringToFront();
    // Every round starts from 'previous'. Saving it again means the peer changed nothing.
    for (const [saved, late, expected] of edit === 'clear' ? [
      ['newer', '', 'newer'],
      ['previous', '', ''],
    ] : [
      ['newer', 'late', 'newer\n\nlate'],
      ['', 'late', 'late'],
      ['same', 'same', 'same'],
      ['previous', 'late', 'late'],
    ]) {
      await replace(peer, 'previous');
      const gate = Promise.withResolvers<void>();
      lookup = gate.promise;
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(home + '[data-draft-ready="false"]');
      await page.type(home, 'typed');
      await replace(page, late);
      await replace(peer, saved);
      gate.resolve();
      await page.waitForSelector(home + '[data-draft-ready="true"]');
      assert.equal(await value(), expected);
      await page.reload();
      await page.waitForSelector(home + '[data-draft-ready="true"]');
      assert.equal(await value(), expected, 'after reopening');
    }
  });
}

for (const outcome of ['fails', 'confirms the workspace', 'changes the workspace']) {
  test('Home keeps typing in its confirmed workspace when a peer refresh ' + outcome, { timeout: 30000 }, async context => {
    const studio = await openStudio(context);
    if (!studio) return;
    const { page, url } = studio;
    const home = '[data-testid="home-composer-input"]';
    const original = { signedIn: true, userId: 'creator', workspaceId: 'A' };
    const other = { ...original, workspaceId: 'B' };
    let account = other;
    let pending = false;
    const startup = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const peer = await page.browserContext().newPage();
    await peer.goto(url + '/api/projects');
    await page.bringToFront();
    await page.setRequestInterception(true);
    page.on('request', async request => {
      const { pathname, search } = new URL(request.url());
      const json = (body: unknown) => request.respond({ contentType: 'application/json', body: JSON.stringify(body) });
      if (pathname === '/api/projects' && request.method() === 'GET') {
        return json({ projects: [], draftScope: JSON.stringify([account.userId, account.workspaceId]) });
      }
      if (pathname === '/api/account/status') {
        if (pending && !search) await startup.promise;
        else if (pending) {
          refreshing.resolve();
          await refresh.promise;
          if (outcome === 'fails') return request.respond(failedResponse);
          return json({ account: outcome === 'changes the workspace' ? other : original });
        }
        return json({ account });
      }
      return request.continue();
    });
    const value = () => page.$eval(home, el => (el as HTMLTextAreaElement).value);
    async function reopen(identity: typeof original) {
      account = identity;
      pending = false;
      await page.goto(url);
      await page.waitForSelector(home + '[data-draft-ready="true"]');
      return value();
    }
    await reopen(other);
    await page.type(home, 'other draft');
    account = original;
    pending = true;
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(home + '[data-draft-ready="true"]');
    await page.type(home, 'early');
    const session = await peer.createCDPSession();
    await session.send('DOMStorage.enable');
    await session.send('DOMStorage.setDOMStorageItem', {
      storageId: { securityOrigin: new URL(url).origin, isLocalStorage: true },
      key: 'opentv.accountChanged', value: 'updated:1',
    });
    await refreshing.promise;
    await page.type(home, ' tail');
    assert.equal(await value(), 'early tail');
    const answered = page.waitForResponse(response => response.url().includes('/api/account/status?'));
    refresh.resolve();
    await answered;
    const visible = outcome === 'changes the workspace' ? 'other draft' : 'early tail';
    await context.waitFor(async () => assert.equal(await value(), visible));
    startup.resolve();
    assert.equal(await reopen(original), 'early tail');
    assert.equal(await reopen(other), 'other draft');
  });
}

for (const outcome of ['fails', 'confirms the workspace', 'changes the workspace']) {
  for (const edit of ['rewrite', 'clear']) {
    test(`Home keeps a ${edit} made after a list retry when the peer refresh ${outcome}`, { timeout: 30000 }, async context => {
      const studio = await openStudio(context);
      if (!studio) return;
      const { page, url } = studio;
      const home = '[data-testid="home-composer-input"]';
      const notice = '[data-testid="project-list-notice"]';
      const original = { signedIn: true, userId: 'creator', workspaceId: 'A' };
      const other = { ...original, workspaceId: 'B' };
      let account = other;
      let pending = false;
      let failList = false;
      const startup = Promise.withResolvers<void>();
      const refreshing = Promise.withResolvers<void>();
      const refresh = Promise.withResolvers<void>();
      const peer = await page.browserContext().newPage();
      await peer.goto(url + '/api/projects');
      await page.bringToFront();
      await page.setRequestInterception(true);
      page.on('request', async request => {
        const { pathname, search } = new URL(request.url());
        const json = (body: unknown) => request.respond({ contentType: 'application/json', body: JSON.stringify(body) });
        if (pathname === '/api/projects' && request.method() === 'GET') {
          if (failList) return request.respond(failedResponse);
          return json({ projects: [], draftScope: JSON.stringify([account.userId, account.workspaceId]) });
        }
        if (pathname === '/api/account/status') {
          if (pending && !search) await startup.promise;
          else if (pending) {
            refreshing.resolve();
            await refresh.promise;
            if (outcome === 'fails') return request.respond(failedResponse);
            return json({ account: outcome === 'changes the workspace' ? other : original });
          }
          return json({ account });
        }
        return request.continue();
      });
      const value = () => page.$eval(home, el => (el as HTMLTextAreaElement).value);
      async function reopen(identity: typeof original) {
        account = identity;
        pending = false;
        await page.goto(url);
        await page.waitForSelector(home + '[data-draft-ready="true"]');
        return value();
      }
      await reopen(other);
      await page.type(home, 'other draft');
      await reopen(original);
      await page.type(home, 'original draft');
      pending = true;
      failList = true;
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(notice);
      await page.waitForSelector(home + '[data-draft-ready="false"]');
      await page.type(home, 'early');
      const session = await peer.createCDPSession();
      await session.send('DOMStorage.enable');
      const storageId = { securityOrigin: new URL(url).origin, isLocalStorage: true };
      await session.send('DOMStorage.setDOMStorageItem', {
        storageId,
        key: 'opentv.accountChanged', value: 'updated:1',
      });
      await refreshing.promise;
      await page.type(home, ' tail');
      failList = false;
      await page.click(notice + ' button');
      await page.waitForSelector(notice, { hidden: true });
      await page.$eval(home, el => (el as HTMLTextAreaElement).select());
      await page.keyboard.press('Backspace');
      const kept = edit === 'clear' ? '' : 'rewritten';
      if (kept) await page.type(home, kept);
      assert.equal(await value(), kept);
      const answered = page.waitForResponse(response => response.url().includes('/api/account/status?'));
      refresh.resolve();
      await answered;
      await context.waitFor(async () => assert.equal(await value(), outcome === 'changes the workspace' ? 'other draft' : kept));
      startup.resolve();
      assert.equal(await reopen(original), kept);
      assert.equal(await reopen(other), 'other draft');
      const { entries } = await session.send('DOMStorage.getDOMStorageItems', { storageId });
      assert.match(JSON.stringify(entries), /other draft/);
      assert.doesNotMatch(JSON.stringify(entries), /early| tail/);
    });
  }
}

const guest = { signedIn: false };
const waiting = { ...guest, connectorInstalled: true, loginPending: true, loginId: 'own' };
const unavailable = { ...guest, connectorInstalled: false };
for (const { event, key, during, result, clear } of [
  { event: 'a peer login fails', key: 'opentv.loginChanged', result: { ...guest, loginCreateFailed: true } },
  { event: 'a peer login is cancelled', key: 'opentv.loginChanged', during: { ...guest, loginPending: true, loginId: 'peer' }, result: guest },
  { event: 'a peer logout ends signed out', key: 'opentv.accountChanged', result: guest },
  { event: 'its own login fails', result: unavailable },
  { event: 'its own login fails', result: unavailable, clear: true },
  { event: 'its own login keeps waiting', result: waiting },
  { event: 'its own login keeps waiting', result: waiting, clear: true },
]) {
  test(`Home keeps ${clear ? 'a clear' : 'all text typed'} while ${event}`, { timeout: 30000 }, async context => {
    const studio = await openStudio(context);
    if (!studio) return;
    const { page, url } = studio;
    const home = '[data-testid="home-composer-input"]';
    const creator = { signedIn: true, userId: 'creator', workspaceId: 'A' };
    let account: object = guest;
    let startup = Promise.resolve();
    let refresh = Promise.withResolvers<void>();
    const peer = await page.browserContext().newPage();
    await peer.goto(url + '/api/projects');
    await page.bringToFront();
    await page.setRequestInterception(true);
    page.on('request', async request => {
      const { pathname, search } = new URL(request.url());
      const json = (body: unknown) => request.respond({ contentType: 'application/json', body: JSON.stringify(body) });
      if (pathname === '/api/projects' && request.method() === 'GET') return json({ projects: [] });
      if (pathname === '/api/account/status' || pathname === '/api/account/login') {
        await (search || request.method() === 'POST' ? refresh.promise : startup);
        return json({ account });
      }
      return request.continue();
    });
    const session = await peer.createCDPSession();
    await session.send('DOMStorage.enable');
    let changes = 0;
    const announce = (phase: string) => session.send('DOMStorage.setDOMStorageItem', {
      storageId: { securityOrigin: new URL(url).origin, isLocalStorage: true }, key: key!, value: `${phase}:peer:${++changes}`,
    });
    async function answer(status: object) {
      account = status;
      const answered = page.waitForResponse(response => response.url().includes(key ? '/api/account/status?' : '/api/account/login'));
      refresh.resolve();
      await answered;
      await page.waitForSelector(home + '[data-draft-ready="true"]');
    }
    const value = () => page.$eval(home, el => (el as HTMLTextAreaElement).value);
    async function reopen(identity: object) {
      account = identity;
      startup = Promise.resolve();
      refresh.resolve();
      await page.goto(url);
      await page.waitForSelector(home + '[data-draft-ready="true"]');
      return value();
    }
    await reopen(guest);
    await page.type(home, 'old guest draft');
    await reopen(creator);
    await page.type(home, 'workspace draft');
    startup = new Promise(() => {});
    refresh = Promise.withResolvers<void>();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(home + '[data-draft-ready="false"]');
    await page.type(home, 'before');
    if (key === 'opentv.loginChanged') {
      await announce('starting');
      await page.type(home, ' during');
    }
    if (during) {
      await announce('updated');
      await answer(during);
      refresh = Promise.withResolvers<void>();
    }
    if (key) await announce('updated');
    else await page.click('[data-testid="sidebar-quick-signin-btn"]');
    if (clear) {
      await page.$eval(home, el => (el as HTMLTextAreaElement).select());
      await page.focus(home);
      await page.keyboard.press('Backspace');
    } else if (key !== 'opentv.loginChanged') await page.type(home, ' during');
    await answer(result);
    if (!clear) await page.type(home, ' after');
    const kept = clear ? '' : 'before during after';
    assert.equal(await value(), kept);
    assert.equal(await reopen(guest), kept);
    assert.equal(await reopen(creator), 'workspace draft');
  });
}

for (const scenario of ['accepted', 'edited', 'failed', 'attachment signed out', 'attachment signed in']) {
  test('early CLI project creation with pending Home draft lookup, ' + scenario, { timeout: 30000 }, async context => {
    const studio = await openStudio(context);
    if (!studio) return;
    const { page, url } = studio;
    page.setDefaultTimeout(8000);
    const home = '[data-testid="home-composer-input"]';
    const launch = '[data-testid="home-composer-launch"]';
    const startup = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    const creation = Promise.withResolvers<void>();
    const submissions: string[] = [];
    const attachment = scenario.startsWith('attachment');
    const account = scenario === 'attachment signed in'
      ? { signedIn: true, userId: 'A', workspaceId: 'one' } : { signedIn: false };
    let delayAccount = !attachment;
    await page.setRequestInterception(true);
    page.on('request', async request => {
      const { pathname, search } = new URL(request.url());
      const json = (body: unknown) => request.respond({ contentType: 'application/json', body: JSON.stringify(body) });
      if (!request.url().startsWith(url + '/')) return request.abort();
      if (pathname === '/api/projects' && request.method() === 'GET') return json({ projects: [] });
      if (pathname === '/api/account/status') {
        if (!search && delayAccount) await startup.promise;
        return json({ account });
      }
      if (pathname === '/api/agents') {
        return json({ agents: [{ id: 'codex', label: 'Codex', installed: true, models: ['quick'] }] });
      }
      if (pathname === '/api/settings') return json({ settings: { defaultAgent: { agentId: 'codex', modelId: 'quick' } } });
      if (pathname.endsWith('/turn')) return request.respond(failedResponse);
      if (pathname === '/api/projects' && request.method() === 'POST') {
        submissions.push(JSON.parse(request.postData()!).initialPrompt);
        submitted.resolve();
        await creation.promise;
        if (scenario === 'failed') return request.respond(failedResponse);
      }
      return request.continue();
    });
    const ready = async () => {
      await page.waitForSelector(home + '[data-draft-ready="true"]');
      return page.$eval(home, el => (el as HTMLTextAreaElement).value);
    };
    if (attachment) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await ready();
      await page.type(home, 'unseen draft');
      delayAccount = true;
    }
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(home + '[data-draft-ready="false"]');
    if (attachment) {
      await page.$eval('[data-testid="home-attach-files-input"]', el => {
        const files = new DataTransfer();
        files.items.add(new File(['A story'], 'story.txt', { type: 'text/plain' }));
        (el as HTMLInputElement).files = files.files;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    } else {
      await page.type(home, 'replacement');
    }
    await page.waitForSelector('[data-testid="home-agent-picker"][data-agent="codex"]');
    await page.waitForSelector(launch + ':enabled');
    await page.click(launch);
    await page.waitForSelector(launch + ':disabled');
    assert.deepEqual(submissions, []);
    startup.resolve();
    await submitted.promise;
    if (attachment) {
      creation.resolve();
      await page.waitForFunction(() => location.pathname.includes('/canvas/'));
      await page.goBack();
      const restored = await ready();
      await page.reload({ waitUntil: 'domcontentloaded' });
      assert.equal(submissions.length, 1);
      assert.equal(await ready(), 'unseen draft');
      assert.equal(restored, 'unseen draft');
      return;
    }
    assert.equal(await ready(), 'replacement');
    if (scenario === 'edited') await page.locator(home).fill('newer');
    creation.resolve();
    if (scenario === 'failed') {
      await page.waitForSelector(launch + ':enabled');
      assert.equal(await ready(), 'replacement');
    } else {
      await page.waitForFunction(() => location.pathname.includes('/canvas/'));
    }
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    assert.equal(await ready(), scenario === 'accepted' ? '' : scenario === 'edited' ? 'newer' : 'replacement');
    assert.deepEqual(submissions, ['replacement']);
  });
}

for (const starter of [false, true]) {
  test('home retains ' + (starter ? 'edited examples' : 'typed prompts') + ' when storage is full', async context => {
    const studio = await openStudio(context);
    if (!studio) return;
    const { page, url } = studio;
    const home = '[data-testid="home-composer-input"]';
    await page.goto(url + '/?lang=zh');
    await page.waitForSelector(home + '[data-draft-ready="true"]');
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.includes('homeDraft')) throw new DOMException('full', 'QuotaExceededError');
        write.call(this, key, value);
      };
    });
    if (starter) await page.locator('.otv-composer-query-pill[aria-pressed]').click();
    const value = () => page.$eval(home, el => (el as HTMLTextAreaElement).value);
    if (starter) assert.ok(await value());
    await page.focus(home);
    await page.keyboard.sendCharacter('At sunrise');
    const draft = await value();
    assert.ok(draft.includes('At sunrise'));
    await page.locator('a[href="/assets"]').click();
    await page.waitForSelector(home, { hidden: true });
    await page.goBack();
    await page.waitForSelector(home);
    assert.equal(await value(), draft);
  });
}

test('featured template failures explain the next step and show only bounded details', async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  let offline = false;
  await page.setRequestInterception(true);
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/templates') return void request.respond({
      contentType: 'application/json',
      body: JSON.stringify({ templates: [{
        id: 'tpl-test', name: 'Example', category: 'short-drama', description: 'Example', aspectRatio: '9:16',
        source: 'prism', featured: true, creationPrompt: 'A lighthouse', nodes: [], edges: [], tags: [], nodeCount: 0,
      }, {
        id: 'custom-test', name: 'Custom', builtin: false, nodes: [], edges: [], tags: [], nodeCount: 0,
      }] }),
    });
    if (['/api/projects', '/api/projects/from-template'].includes(pathname) && request.method() === 'POST') {
      if (offline) return void request.abort();
      return void request.respond(failedResponse);
    }
    if (request.url().startsWith(url + '/') || request.url().startsWith('data:')) return void request.continue();
    void request.abort();
  });
  for (const locale of locales) {
    await page.goto(url + '/?lang=' + locale);
    await page.locator('[data-testid="home-poster-tpl-test"]').click();
    await page.locator('[data-testid="use-preview-template"]').click();
    await checkFailure(page, creationFailure[locale].template, true);
  }
  offline = true;
  await page.goto(url + '/?lang=zh');
  await page.locator('[data-testid="home-poster-tpl-test"]').click();
  await page.locator('[data-testid="use-preview-template"]').click();
  await checkFailure(page, creationFailure['zh-CN'].template, false);
  offline = false;
  await page.goto(url + '/featured?lang=zh');
  await page.locator('[data-testid="remix-template-custom-test"]').click();
  await checkFailure(page, creationFailure['zh-CN'].template, false);
});
