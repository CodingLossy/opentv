import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Page } from 'puppeteer-core';
import type { CanvasDocument } from '../shared/types.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { browserTestConfig, launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

const executablePath = resolveChromeBinary();
const shot = '.react-flow__node[data-id="shot"]';
const jobs = '.otv-subbar-jobs-pill';
const workflow = '.otv-bar-run-btn';

async function drag(page: Page, canvas: string) {
  await page.locator(shot + ' .otv-node-eyebrow-title').hover();
  const box = await page.$eval(shot + ' .otv-node-eyebrow-title', el => el.getBoundingClientRect().toJSON());
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 47, y + 16, { steps: 8 });
  const save = page.waitForResponse(r => r.url() === canvas && r.request().method() === 'PUT' && r.ok());
  await page.mouse.up();
  const ack = await save;
  const sent = JSON.parse(ack.request().postData()!) as CanvasDocument;
  return { sent: sent.nodes[0], saved: ((await ack.json()).canvas as CanvasDocument).nodes[0] };
}

for (const kind of ['image', 'video'] as const) for (const complete of [true, false]) {
  for (const outcome of ['success', 'failed', 'charged', 'cancel', 'disconnect'] as const) {
    test([kind, complete ? 'complete' : 'interrupted', outcome, 'history lookup then Run All'].join(' '), async t => {
      if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires web build and Chrome');
      const f = await replacement(t, kind, 4, complete);
      const { studio, state, before, args } = f;
      const { url } = await studio.listen(0, '127.0.0.1');
      const canvas = url + f.url.split('/nodes/')[0];
      const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox', '--disable-gpu'] });
      const page = await browser.newPage();
      page.setDefaultTimeout(15000);
      await page.setViewport({ width: 1600, height: 1120 });
      const keys = f.keys();
      const gate = Promise.withResolvers<void>();
      let polling = false;
      state.beforePoll = () => { polling = true; return gate.promise; };
      const terminal = new Map<string, string>();
      page.on('response', async r => {
        if (!r.url().includes('/api/jobs/') || !r.ok() || r.request().method() !== 'GET') return;
        const { job } = await r.json();
        if (job?.finishedAt) terminal.set(job.kind, job.status);
      });
      if (outcome === 'disconnect') await page.evaluateOnNewDocument(() => {
        window.EventSource = class extends EventSource {
          constructor(url: string | URL, options?: EventSourceInit) {
            super(url, options);
            window.addEventListener('offline', () => this.dispatchEvent(new Event('error')), { once: true });
          }
        };
      });
      try {
        await page.goto(url + '/projects/' + args[0] + '/canvas/' + args[1]);
        await page.waitForSelector(shot);
        if (kind === 'image') {
          await page.$eval(shot, el => (el as HTMLElement).click());
          await page.locator('[data-testid="media-retry"][data-state="lookup"] button').click();
        } else {
          await page.locator(jobs).click();
          await page.locator('[data-testid="recover-video-order"]').click();
          await page.keyboard.press('Escape');
        }
        await t.waitFor(() => assert.ok(polling), { timeout: 8000 });
        const during = outcome === 'success' ? await drag(page, canvas) : undefined;
        if (outcome === 'failed' || outcome === 'charged') {
          state.imageFailureCost = outcome === 'charged' ? 0.26 : 0;
          state.imageTerminal = 'failed';
          state.pollHandler = () => ({ status: 'failed', actual_cost_usd: state.imageFailureCost });
        }
        if (outcome === 'cancel') {
          if (kind === 'image') {
            await page.locator(jobs).click();
            const cancelled = page.waitForResponse(r => r.url().includes('/cancel?') && r.ok());
            await page.locator('[data-testid^="cancel-job-"]').click();
            assert.equal((await (await cancelled).json()).ok, true);
            await page.keyboard.press('Escape');
          } else {
            // Jobs video recovery is a single request without a cancel endpoint.
            await page.reload();
            await page.waitForSelector(shot);
            await page.$eval(shot, el => (el as HTMLElement).click());
            await page.waitForSelector('.otv-param-dock');
          }
        }
        if (outcome === 'disconnect') await page.setOfflineMode(true);
        gate.resolve();
        await t.waitFor(() => assert.ok(!studio.executor.isNodeRunning(...args)), { timeout: 10000 });
        if (outcome === 'disconnect') {
          const connected = page.waitForResponse(r => r.url().includes('/events?projectId=') && r.ok());
          await page.setOfflineMode(false);
          await connected;
          await page.waitForNetworkIdle();
        }
        if (kind === 'image') await t.waitFor(() => assert.ok(terminal.has('node')), { timeout: 12000 });
        if (outcome === 'failed' || outcome === 'charged') await page.waitForSelector('.otv-toast');
        state.beforePoll = state.imageTerminal = state.pollHandler = undefined;
        if (kind === 'image' && outcome === 'cancel') assert.equal(terminal.get('node'), 'cancelled');
        const prior = await f.selection();
        if (browserTestConfig.screenshots && kind === 'image' && complete && outcome === 'failed') {
          mkdirSync(browserTestConfig.screenshots, { recursive: true });
          await page.screenshot({ path: path.join(browserTestConfig.screenshots, 'history-lookup.png') });
        }
        const after = await drag(page, canvas);
        assert.deepEqual(f.keys(), keys);
        await page.locator(workflow + ':enabled').click();
        await t.waitFor(async () => {
          const confirm = await page.$('[data-testid="app-confirmation-confirm"]');
          if (confirm) await confirm.click();
          assert.ok(terminal.has('workflow'));
        }, { timeout: 12000 });
        const delivered = outcome === 'success' || outcome === 'disconnect' || (kind === 'video' && outcome === 'cancel');
        const expected = !complete && delivered ? 4 : 0;
        const added = f.keys().slice(keys.length);
        assert.equal(added.length, expected);
        assert.equal(after.saved.data.takeHistory?.filter(take => take.id === f.takeId).length, Number(delivered));
        if (!expected) {
          assert.deepEqual((await f.selection()).outputAssets, before.outputAssets);
          assert.equal((await f.selection()).status, before.status);
        } else {
          assert.equal(new Set(added).size, 4);
          assert.ok(added.every(key => key && !keys.includes(key)));
          assert.equal((await f.selection()).outputAssets?.length, 4);
        }
        for (const data of [prior, after.sent.data, after.saved.data, ...(during ? [during.sent.data, during.saved.data] : [])]) {
          assert.equal(data.status, before.status);
          assert.equal(data.lastJobId, before.lastJobId);
          assert.equal(data.errorMessage, before.errorMessage);
          assert.deepEqual(data.outputAssets, before.outputAssets);
          assert.equal(data.activeTakeIndex, before.activeTakeIndex);
        }
      } finally {
        gate.resolve();
        await browser.close();
      }
    });
  }
}

test('a second window can edit, undo and redo across a history delivery without dropping the recovered take', async t => {
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires web build and Chrome');
  const f = await replacement(t, 'image', 4, true);
  const { studio, state, before, args } = f;
  const { url } = await studio.listen(0, '127.0.0.1');
  const canvas = url + f.url.split('/nodes/')[0];
  const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const [editor, lookup] = await Promise.all([browser.newPage(), browser.newPage()]);
  const poll = Promise.withResolvers<void>();
  const keys = f.keys();
  let polling = false;
  state.beforePoll = () => { polling = true; return poll.promise; };
  try {
    for (const page of [editor, lookup]) {
      await page.bringToFront();
      await page.setViewport({ width: 1600, height: 1120 });
      await page.goto(url + '/projects/' + args[0] + '/canvas/' + args[1]);
      await page.waitForSelector(shot);
      await page.$eval(shot, el => (el as HTMLElement).click());
    }
    await lookup.locator('[data-testid="media-retry"][data-state="lookup"] button').click();
    await t.waitFor(() => assert.ok(polling), { timeout: 8000 });
    await editor.bringToFront();
    editor.setDefaultTimeout(15000);
    await editor.waitForSelector('.otv-dock-prompt-rich');
    const saved = () => editor.waitForResponse(r => r.url() === canvas && r.request().method() === 'PUT' && r.ok());
    const edit = saved();
    await editor.$eval('.otv-dock-prompt-rich', el => {
      el.textContent = 'edited during lookup';
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await edit;
    const moved = await drag(editor, canvas);
    assert.equal(moved.saved.data.prompt, 'edited during lookup');
    poll.resolve();
    await t.waitFor(async () => assert.equal((await f.selection()).takeHistory?.at(-1)?.id, f.takeId), { timeout: 8000 });
    for (const redo of [false, true]) {
      const ack = saved();
      await editor.locator(redo ? '[data-testid="redo-btn"]' : '[data-testid="undo-btn"]').click();
      const { canvas: result } = await (await ack).json();
      const { position, data } = result.nodes[0];
      assert.equal(position.x === moved.saved.position.x, redo);
      assert.equal(data.prompt, 'edited during lookup');
      assert.equal(data.status, before.status);
      assert.equal(data.lastJobId, before.lastJobId);
      assert.deepEqual(data.outputAssets, before.outputAssets);
      assert.equal(data.takeHistory.at(-1).id, f.takeId);
    }
    await editor.reload({ waitUntil: 'networkidle2' });
    await editor.waitForSelector(shot);
    await editor.$eval(shot, el => (el as HTMLElement).click());
    await editor.waitForFunction(() => document.querySelector('.otv-dock-prompt-rich')?.textContent === 'edited during lookup');
    assert.equal((await drag(editor, canvas)).sent.data.prompt, 'edited during lookup');
    assert.deepEqual(f.keys(), keys);
  } finally {
    poll.resolve();
    await browser.close();
  }
});
