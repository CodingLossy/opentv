import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';

test('text dock only offers available take details and preserves media summaries', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { runtime, studio, url } = await createTv104Fixture(t);
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const screenshots = browserTestConfig.screenshots;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [locale, width] of [['zh-CN', 960], ['en-US', 1440]] as const) {
    await studio.providers.updateUserSettings({ locale });
    const { project, canvas } = await studio.store.createProject({ name: 'Dock', aspectRatio: '9:16' });
    const textTypes = ['text', 'script', 'director'] as const;
    const takeHistory = ['First', 'Second'].map(id => ({ id, createdAt: '', prompt: id, textContent: id }));
    const nodes = [
      ...textTypes.flatMap(type => [
        { id: type, type, data: {} },
        { id: type + '-takes', type, data: { takeHistory, activeTakeIndex: 1 } },
        { id: type + '-cost', type, data: { lastCostUsd: 0.25 } },
      ]),
      ...(['image', 'video', 'audio'] as const).map(type => ({ id: type, type, data: {} })),
      {
        id: 'script-manual', type: 'script' as const,
        data: {
          mode: 'manual' as const, takeHistory, activeTakeIndex: 1,
          scriptShots: [{ id: 'shot', index: 1, title: 'Shot', scene: 'Rain', visualPrompt: 'Rain', durationSec: 5 }],
        },
      },
    ];
    for (const [i, node] of nodes.entries()) {
      await studio.store.addNode(project.id, canvas.id, {
        ...node, position: { x: (i % 3) * 460, y: Math.floor(i / 3) * 520 },
      });
    }
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.setViewport({ width, height: 900 });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id);
    const button = '[data-testid="dock-params-btn"]';
    const panel = '[data-testid="dock-params-popover"]';
    // Selecting a node pans the canvas, so coordinate clicks can miss the moving dock.
    const click = (selector: string) => page.$eval(selector, el => (el as HTMLElement).click());
    const select = async (id: string) => {
      const node = '.react-flow__node[data-id="' + id + '"]';
      await page.waitForSelector(node);
      await click(node);
      await page.waitForSelector(node + '.selected');
      await page.waitForSelector('.otv-dock-footer-controls');
    };
    const label = () => page.$eval(button, el => el.textContent);
    for (const type of textTypes) {
      await t.test(type + ' in ' + locale, async () => {
        await select(type);
        if (screenshots) await page.screenshot({ path: path.join(screenshots, type + '-' + locale + '.png') });
        assert.equal(await page.$(button), null);
        assert.equal(await page.$('.otv-dock-footer-controls > .otv-dock-sep:last-child'), null);
        await select(type + '-takes');
        assert.equal(await label(), 'v2');
        await click(button);
        await page.waitForSelector(panel + ' .otv-chip');
        await click(panel + ' .otv-chip');
        await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'v1', {}, button);
        await select(type + '-cost');
        assert.equal(await label(), '$0.2500');
        await click(button);
        await page.waitForSelector(panel);
        assert.match(await page.$eval(panel, el => el.textContent ?? ''), /\$0\.2500/);
      });
    }
    await select('script-manual');
    assert.equal(await page.$(button), null);
    for (const [type, pattern] of [['image', /9:16 · .+ · 1[张×]/], ['video', /9:16 · .+ · \d+s · 1[个×]/], ['audio', /Voiceover Track|人声对白轨/]] as const) {
      await select(type);
      assert.match(await label() ?? '', pattern);
    }
    await page.close();
  }
});
