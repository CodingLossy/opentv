import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launchBrowser } from './helpers/browser.ts';
import {
  closeVideoEditor,
  navigateToCanvas,
  openVideoEditorFromCanvas,
  trackUnexpectedDialogs,
  waitForPersistedSubtitleStyles,
  waitForSubtitleStyle,
} from './helpers/editor-workbench.ts';
import { createServer } from '../server/index.ts';
import { storedCanvas, templateMediaSource } from '../server/projects/asset-paths.ts';
import {
  buildExportTimeline,
  computeActualContentEndSec,
  computeClipTargetTime,
  parseAspectNumeric,
  resolveTimelineClipMediaCandidates,
} from '../web/src/components/workbenches/videoeditor/timelineUtils.ts';

const WEB_DIST_DIR = path.resolve('web/dist');

function resolveChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

describe('Video Editor & 3D Director Workbench Desktop Insets & Preview Monitor', () => {
  it('resolveTimelineClipMediaCandidates prioritizes cross-project/external thumbnailUrl and keeps assetPath fallback', () => {
    const localOnly = resolveTimelineClipMediaCandidates('proj-a', {
      assetPath: 'assets/clip1.mp4',
      thumbnailUrl: undefined,
    });
    assert.equal(localOnly.length, 1);
    assert.ok(localOnly[0].includes('/projects/proj-a/assets/file?path=assets%2Fclip1.mp4'));

    const crossProj = resolveTimelineClipMediaCandidates('proj-b', {
      assetPath: 'assets/clip1.mp4',
      thumbnailUrl: '/api/projects/proj-a/assets/file?path=assets%2Fclip1.mp4',
    });
    assert.equal(crossProj.length, 2);
    assert.ok(crossProj[0].includes('/projects/proj-a/assets/file?path=assets%2Fclip1.mp4'));
    assert.ok(crossProj[1].includes('/projects/proj-b/assets/file?path=assets%2Fclip1.mp4'));

    const externalThumb = resolveTimelineClipMediaCandidates('proj-a', {
      assetPath: 'assets/clip1.mp4',
      thumbnailUrl: 'https://cdn.example.com/clip1.mp4',
    });
    assert.deepEqual(externalThumb[0], 'https://cdn.example.com/clip1.mp4');
    assert.ok(externalThumb[1].includes('/projects/proj-a/assets/file?path=assets%2Fclip1.mp4'));

    assert.equal(parseAspectNumeric('16:9'), 16 / 9);
    assert.equal(parseAspectNumeric('9:16'), 9 / 16);
    assert.equal(computeClipTargetTime({ startSec: 0, trimStartSec: 0, speed: 1 }, 6, 4.5), 4.48);
  });

  it('preserves cross-project clip sourceProjectId across canvas save and reload', async () => {
    const persisted = storedCanvas({
      id: 'canvas-1',
      projectId: 'proj-target',
      name: 'Main',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      nodes: [
        {
          id: 'ed-1',
          type: 'editor',
          position: { x: 0, y: 0 },
          data: {
            nodeType: 'editor',
            status: 'idle',
            label: 'Master',
            editorTimeline: {
              aspectRatio: '16:9',
              fps: 24,
              resolution: '1080p',
              clips: [
                {
                  id: 'c-cross',
                  label: 'Cross-project clip',
                  track: 'video',
                  kind: 'video',
                  assetPath: 'assets/clip1.mp4',
                  thumbnailUrl: '/api/projects/proj-source/assets/file?path=assets%2Fclip1.mp4',
                  startSec: 0,
                  durationSec: 5,
                },
                {
                  id: 'c-same',
                  label: 'Same-project clip',
                  track: 'video',
                  kind: 'video',
                  assetPath: 'assets/clip2.mp4',
                  thumbnailUrl: '/api/projects/proj-target/assets/file?path=assets%2Fclip2.mp4',
                  startSec: 5,
                  durationSec: 5,
                },
              ],
              subtitles: [],
            },
          },
        },
      ],
      edges: [],
    });

    const clips = persisted.nodes[0].data.editorTimeline?.clips ?? [];
    assert.equal(clips[0].thumbnailUrl, undefined);
    assert.equal(clips[0].sourceProjectId, 'proj-source');
    assert.equal(clips[1].thumbnailUrl, undefined);
    assert.equal(clips[1].sourceProjectId, undefined);

    const resolvedCross = resolveTimelineClipMediaCandidates('proj-target', clips[0]);
    assert.ok(resolvedCross[0].includes('/projects/proj-source/assets/file?path=assets%2Fclip1.mp4'));
    assert.equal(resolvedCross.length, 1);
    for (const thumbnailUrl of ['assets/clip1.mp4', 'https://cdn.example.com/clip1.mp4']) {
      assert.deepEqual(resolveTimelineClipMediaCandidates('proj-target', { ...clips[0], thumbnailUrl }), resolvedCross);
    }
  });

  async function editorFixture(t: TestContext, beforeSave?: () => Promise<boolean>) {
    const executablePath = resolveChromeBinary();
    if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      t.skip('Requires built web/dist and local Chrome binary');
      return;
    }

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-wb-inset-'));
    const handle = await createServer({
      projectsDir: path.join(tmp, 'projects'),
      configPath: path.join(tmp, 'config.json'),
      templatesPath: path.join(tmp, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
      writeRuntimeState: false,
    });

    const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox'] });
    t.after(async () => {
      await browser.close();
      await handle.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const { project, canvas } = await handle.store.createProject({ name: 'Workbench Inset Test' });
    const { url } = await handle.listen(0, '127.0.0.1');
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const dialogs = trackUnexpectedDialogs(page);
    // Control when the probe returns relative to preview metadata and manual edits.
    const probe = Promise.withResolvers<void>();
    await page.setRequestInterception(true);
    page.on('request', async request => {
      if (request.url().includes('/media/probe?')) await probe.promise;
      if (beforeSave && request.method() === 'PUT' && request.url().endsWith('/canvases/' + canvas.id)) {
        if (!await beforeSave()) {
          await request.respond({ status: 503, contentType: 'application/json', body: '{"error":"Test write failure"}' });
          return;
        }
      }
      await request.continue();
    });
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      (window as unknown as Record<string, unknown>).__OPENTV_DESKTOP__ = {
        platform: 'darwin',
        insetLeft: 76,
        pageZoom: () => 0.5,
      };
    });

    // Compare the canvas tools with the editor's aspect-ratio selector after transitions settle.
    const toggleFills = async (group: string) => {
      const idle = group + ' button[aria-pressed="false"]';
      const active = group + ' button[aria-pressed="true"]';
      const fill = (selector: string) => page.$eval(selector, async el => {
        await Promise.all(el.getAnimations().map(animation => animation.finished));
        return getComputedStyle(el).backgroundColor;
      });
      await page.hover(idle);
      const hover = await fill(idle);
      const selected = await fill(active);
      assert.notEqual(hover, selected, group);
      await page.hover(active);
      assert.equal(await fill(active), selected, group);
      return { hover, selected };
    };
    const pageZoomAvailable = () => page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key: '=', ctrlKey: true, altKey: true, bubbles: true, cancelable: true,
    })));
    const canvasUrl = `${url}/projects/${project.id}/canvas/${canvas.id}`;
    const openCanvas = async (step = 'open canvas') => {
      await navigateToCanvas(page, canvasUrl, dialogs, step);
    };
    const closeEditor = async (step = 'close video editor') => {
      await closeVideoEditor(page, dialogs, step);
    };
    const open = async ({ checkFills = false, step = 'open video editor' } = {}) => {
      await openCanvas(step);
      assert.ok(await pageZoomAvailable(), 'The canvas must leave the page zoom accelerator available');
      const canvasFills = checkFills ? await toggleFills('.otv-canvas-bottom-bar-track') : null;
      await openVideoEditorFromCanvas(page, dialogs, step);
      assert.ok(await pageZoomAvailable(), 'The timeline must leave the page zoom accelerator available');
      if (canvasFills) assert.deepEqual(await toggleFills('.otv-ve-seg-group'), canvasFills);
    };
    return { tmp, handle, project, canvas, page, open, openCanvas, closeEditor, dialogs, probe };
  }

  async function seedCaptions({ handle, project, canvas }: NonNullable<Awaited<ReturnType<typeof editorFixture>>>) {
    const assetPath = 'assets/background.mp4';
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=320x180:d=3',
      '-c:v', 'libx264', path.join(project.rootDir, assetPath)]);
    await handle.store.updateCanvas(project.id, canvas.id, {
      nodes: [{ id: 'edit', type: 'editor', position: { x: 100, y: 100 }, data: {
        nodeType: 'editor', status: 'idle', label: 'Subtitles', editorTimeline: {
          aspectRatio: '16:9', fps: 24, resolution: '720p', burnSubtitles: true,
          clips: [{ id: 'clip', track: 'video', kind: 'video', assetPath, label: 'Background',
            startSec: 0, durationSec: 3 }],
          subtitles: ['First caption', 'Second caption'].map((text, i) => ({
            id: 'cue-' + i, text, startSec: i, endSec: i + 1,
          })),
        },
      } }], edges: [],
    });
  }

  const editorCard = '.react-flow__node[data-id="edit"]';
  const openEditor = '[data-testid="open-video-editor-btn"]';
  const workbench = '[data-testid="video-editor-workbench"]';

  it('fills the duration of cached template audio without extending a trimmed copy', async t => {
    const fixture = await editorFixture(t);
    if (!fixture) return;
    await seedCaptions(fixture);
    const { handle, project, canvas, page, probe, open } = fixture;
    const { nodes } = await handle.store.getCanvas(project.id, canvas.id);
    const url = 'https://files.tapnow.media/test.wav';
    const assetPath = 'remote/test.wav';
    const asset = { id: 'wav', kind: 'audio', relativePath: assetPath, name: 'test.wav', url, createdAt: project.createdAt } as const;
    const wav = path.join(project.rootDir, templateMediaSource(asset)!.cachePath);
    await mkdir(path.dirname(wav), { recursive: true });
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=8000:d=8', wav]);
    nodes.push({ id: 'sound', type: 'audio', position: { x: 550, y: 100 }, data: {
      nodeType: 'audio', status: 'completed', label: 'Sound', outputAssets: [asset],
    } });
    const audio = { kind: 'audio', track: 'audio-vo', assetPath, sourceNodeId: 'sound', startSec: 0 } as const;
    nodes[0].data.editorTimeline!.clips.push(
      { ...audio, id: 'full', label: 'Full', durationSec: 4, trimEndSec: 4 },
      { ...audio, id: 'trim', label: 'Trim', durationSec: 2, trimEndSec: 2 },
    );
    await handle.store.updateCanvas(project.id, canvas.id, { nodes });
    probe.resolve();
    await open();
    await page.waitForSelector('.otv-ve-clip[title="Full (8.0s)"]');
    assert.ok(await page.$('.otv-ve-clip[title="Trim (2.0s)"]'));
  });

  it('deletes the selected timeline clip without deleting its canvas node', async t => {
    const fixture = await editorFixture(t);
    if (!fixture) return;
    const { handle, project, canvas, page, openCanvas, probe } = fixture;
    probe.resolve();
    await seedCaptions(fixture);
    await openCanvas();
    await page.locator(openEditor).click();
    await page.waitForSelector(editorCard + '.selected');
    await page.locator('::-p-aria(字幕[role="tab"]), ::-p-aria(Subtitles[role="tab"])').click();
    await page.locator('.otv-ve-sub-cue-card').click();
    await page.focus('#ve-sub-text');
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Home');
    await page.keyboard.press('Delete');
    assert.equal(await page.$eval('#ve-sub-text', el => (el as HTMLTextAreaElement).value), 'irst captio');
    await page.locator('.otv-ve-clip-video').click();
    await page.waitForSelector('.otv-ve-clip-video.is-selected');
    await page.focus('.otv-ve-clip-video');
    await page.keyboard.press('Delete');
    await page.waitForSelector('.otv-ve-clip-video', { hidden: true });
    await page.keyboard.press('Backspace');
    await page.locator('[data-testid="close-video-editor-btn"]').click();
    await page.waitForSelector(workbench, { hidden: true });
    const doc = await handle.store.getCanvas(project.id, canvas.id);
    assert.deepEqual(doc.nodes.map(node => node.id), ['edit']);
    assert.deepEqual(doc.nodes[0].data.editorTimeline?.clips, []);
    assert.deepEqual(doc.nodes[0].data.editorTimeline?.subtitles.map(cue => cue.text), ['irst captio', 'Second caption']);
  });

  it('protects focused editor controls while canvas deletion and undo preserve the saved edit', async t => {
    const fixture = await editorFixture(t);
    if (!fixture) return;
    const { handle, project, canvas, page, openCanvas, probe } = fixture;
    probe.resolve();
    await seedCaptions(fixture);
    await openCanvas();
    const readNodes = async () => (await handle.store.getCanvas(project.id, canvas.id)).nodes;
    await page.locator(editorCard + ' .otv-node-eyebrow-title').click();
    await page.waitForSelector(editorCard + '.selected');
    for (const control of [openEditor, '[data-testid="dock-open-video-editor-btn"]']) {
      await page.focus(control);
      await page.keyboard.press('Delete');
      await page.keyboard.press('Backspace');
      assert.ok(await page.$(editorCard + '.selected'), control);
    }
    await page.focus(openEditor);
    await page.keyboard.press('Enter');
    await page.waitForSelector(workbench, { visible: true });
    await page.keyboard.press('Escape');
    await page.waitForSelector(workbench, { hidden: true });
    const original = await readNodes();
    assert.equal(original[0].data.editorTimeline?.clips.length, 1);
    const saved = () => page.waitForResponse(response =>
      response.request().method() === 'PUT' && response.url().endsWith('/canvases/' + canvas.id) && response.ok(),
    );
    for (const modifier of ['Control', 'Meta'] as const) {
      await page.locator(editorCard + ' .otv-node-eyebrow-title').click();
      const deleted = saved();
      await page.keyboard.press('Delete');
      await deleted;
      assert.deepEqual(await readNodes(), []);
      const restored = saved();
      await page.keyboard.down(modifier);
      await page.keyboard.press('z');
      await page.keyboard.up(modifier);
      await restored;
      assert.deepEqual(await readNodes(), original);
      await page.waitForSelector(editorCard);
    }
  });

  it('reports pending and failed writes and closes only after the last editor edit is acknowledged', async t => {
    let gate = Promise.withResolvers<void>();
    let started = Promise.withResolvers<void>();
    let fail = false;
    let failedWrites = 0;
    const fixture = await editorFixture(t, async () => {
      started.resolve();
      await gate.promise;
      if (fail) failedWrites++;
      return !fail;
    });
    if (!fixture) return;
    gate.resolve();
    const { handle, project, canvas, page, open, probe } = fixture;
    probe.resolve();
    await seedCaptions(fixture);
    const editor = '[data-testid="video-editor-workbench"]';
    const saved = '.otv-ve-save-pill[data-saving="false"]';
    const saving = '.otv-ve-save-pill[data-saving="true"]';
    const retry = '[data-testid="editor-save-retry"]';
    const dialog = '[data-testid="editor-save-recovery"]';
    const close = '[data-testid="close-video-editor-btn"]';
    const selectCaption = async () => {
      await page.locator('::-p-aria(字幕[role="tab"]), ::-p-aria(Subtitles[role="tab"])').click();
      await page.locator('.otv-ve-sub-cue-card').click();
      await page.waitForSelector(saved);
    };
    await open();
    await selectCaption();
    const edit = (text: string) => page.locator('#ve-sub-text').fill(text);
    started = Promise.withResolvers<void>();
    gate = Promise.withResolvers<void>();
    await edit('Pending revision');
    await Promise.race([started.promise, delay(8000).then(() => { throw new Error('Editor PUT did not start'); })]);
    await page.waitForSelector(saving);
    await edit('Last revision before close');
    await page.locator(close).click();
    assert.ok(await page.$(editor));
    const before = await handle.store.getCanvas(project.id, canvas.id);
    assert.notEqual(before.nodes[0].data.editorTimeline!.subtitles[0].text, 'Last revision before close');
    gate.resolve();
    await page.waitForSelector(editor, { hidden: true });
    const after = await handle.store.getCanvas(project.id, canvas.id);
    assert.equal(after.nodes[0].data.editorTimeline!.subtitles[0].text, 'Last revision before close');

    await open();
    await selectCaption();
    fail = true;
    await edit('Recover this caption');
    // Let the automatic backoff finish before exercising the manual retry.
    const deadline = AbortSignal.timeout(16000);
    while (failedWrites < 4) await delay(50, undefined, { signal: deadline });
    await page.waitForSelector(retry);
    await page.keyboard.press('Escape');
    await page.waitForSelector(dialog);
    await page.locator('[data-testid="editor-save-recovery-cancel"]').click();
    await page.waitForSelector(dialog, { hidden: true });
    assert.equal(await page.$eval('#ve-sub-text', el => (el as HTMLTextAreaElement).value), 'Recover this caption');
    fail = false;
    await page.locator(retry).click();
    await page.waitForSelector(saved);
    fail = true;
    await edit('Final recovered caption');
    await page.waitForSelector(retry);
    await page.locator(close).click();
    await page.waitForSelector(dialog);
    fail = false;
    await page.locator('[data-testid="editor-save-recovery-confirm"]').click();
    await page.waitForSelector(editor, { hidden: true });
    const recovered = await handle.store.getCanvas(project.id, canvas.id);
    assert.equal(recovered.nodes[0].data.editorTimeline!.subtitles[0].text, 'Final recovered caption');
  });

  it('previews, saves and restores individual and batch subtitle styles', async t => {
    const fixture = await editorFixture(t);
    if (!fixture) return;
    const { handle, project, canvas, page, open, closeEditor, dialogs, probe } = fixture;
    await seedCaptions(fixture);
    const click = (selector: string) => page.locator(selector).click();
    const tab = '::-p-aria(字幕[role="tab"]), ::-p-aria(Subtitles[role="tab"])';
    const cue = '.otv-ve-subtitle-cue';
    const selectCue = (index: number) => click(`.otv-ve-sub-cue-card:nth-of-type(${index + 1})`);
    const style = (name: string, step: string, text?: string) =>
      waitForSubtitleStyle(page, name, dialogs, step, text);
    const saved = (expected: string[], step: string) => waitForPersistedSubtitleStyles(async () => {
      const document = await handle.store.getCanvas(project.id, canvas.id);
      const timeline = document.nodes[0].data.editorTimeline!;
      return timeline.subtitles.map(sub => sub.style ?? timeline.defaultSubtitleStyle ?? 'classic');
    }, expected, step);

    probe.resolve();
    await open({ step: 'initial editor open' });
    await click(tab);
    await selectCue(0);
    await click('button::-p-text(醒目黄字), button::-p-text(Vivid Yellow)');
    await style('vivid', 'preview individual vivid style on cue 1', 'First caption');
    assert.equal(await page.$eval(cue, el => getComputedStyle(el).color), 'rgb(255, 220, 50)');
    await saved(['vivid', 'classic'], 'persist individual subtitle style');
    await closeEditor('close after individual subtitle style');
    await open({ step: 'reopen after individual subtitle style' });
    await style('vivid', 'restore individual vivid style on cue 1', 'First caption');
    assert.equal(await page.$eval(cue, el => getComputedStyle(el).color), 'rgb(255, 220, 50)');
    await click(tab);
    await selectCue(1);
    await style('classic', 'preserve classic style on cue 2 after individual reopen', 'Second caption');

    await selectCue(0);
    await click('button::-p-text(应用到全部字幕), button::-p-text(Apply to all subtitles)');
    await saved(['vivid', 'vivid'], 'persist batch subtitle styles');
    await page.keyboard.down('Control');
    await page.keyboard.press('z');
    await page.keyboard.up('Control');
    await saved(['vivid', 'classic'], 'undo batch subtitle styles');
    await page.keyboard.down('Control');
    await page.keyboard.down('Shift');
    await page.keyboard.press('z');
    await page.keyboard.up('Shift');
    await page.keyboard.up('Control');
    await saved(['vivid', 'vivid'], 'redo batch subtitle styles');
    await closeEditor('close after batch subtitle style');
    await open({ step: 'reopen after batch subtitle style' });
    await style('vivid', 'restore batch vivid style on cue 1', 'First caption');
    assert.equal(await page.$eval(cue, el => getComputedStyle(el).color), 'rgb(255, 220, 50)');
    await click(tab);
    await selectCue(1);
    await style('vivid', 'restore batch vivid style on cue 2', 'Second caption');
    assert.equal(await page.$eval(cue, el => getComputedStyle(el).color), 'rgb(255, 220, 50)');
  });

  for (const [duration, trim] of [[2, false], [8, false], [8, true]] as const) {
    it(`keeps an automatic ${duration}s + 5s sequence aligned${trim ? ' after a manual trim to 5s' : ''}`, async t => {
      const fixture = await editorFixture(t);
      if (!fixture) return;
      const { handle, project, canvas, page, open, probe } = fixture;
      const { project: source } = await handle.store.createProject({ name: 'Other footage' });
      const relativePath = 'assets/shot.mp4';
      for (const [owner, seconds] of [[project, duration], [source, 5]] as const) {
        execFileSync('ffmpeg', [
          '-v', 'error', '-f', 'lavfi', '-i', `color=s=160x90:d=${seconds}:r=24`,
          '-c:v', 'libx264', path.join(owner.rootDir, relativePath),
        ]);
      }
      const asset = { kind: 'video', name: 'shot.mp4', relativePath, createdAt: project.createdAt } as const;
      await handle.store.updateCanvas(project.id, canvas.id, {
        nodes: [{
          id: 'shots', type: 'video', position: { x: 80, y: 100 },
          data: { nodeType: 'video', status: 'completed', label: 'Shots', outputAssets: [
            { ...asset, id: 'first' }, { ...asset, id: 'second', sourceProjectId: source.id },
          ] },
        }, {
          id: 'edit', type: 'editor', position: { x: 460, y: 100 },
          data: { nodeType: 'editor', status: 'idle', label: 'Edit' },
        }],
        edges: [{ id: 'edge', source: 'shots', target: 'edit' }],
      });
      await open();
      if (trim) {
        await page.$eval('.otv-ve-stage-layer video', video => video.dispatchEvent(new Event('loadedmetadata')));
        await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#ve-clip-dur')?.value === '8');
        await page.$eval('#ve-clip-dur', input => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '5');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      probe.resolve();
      const deadline = AbortSignal.timeout(8000);
      for (;;) {
        const saved = await handle.store.getCanvas(project.id, canvas.id);
        const timeline = saved.nodes.find(n => n.id === 'edit')!.data.editorTimeline;
        if (timeline?.clips[1].sourceDurationSec === 5) {
          const [first, second] = timeline.clips;
          assert.equal(first.sourceDurationSec, duration);
          assert.equal(first.durationSec, trim ? 5 : duration);
          if (!trim) {
            assert.equal(second.startSec, duration);
            assert.equal(computeActualContentEndSec(timeline), computeActualContentEndSec(buildExportTimeline(timeline)));
          }
          break;
        }
        await delay(50, undefined, { signal: deadline });
      }
    });
  }

  it('probes same-path clips by project and preserves desktop insets, framing and video playback', async (t) => {
    const fixture = await editorFixture(t);
    if (!fixture) return;
    const { tmp, handle, project, canvas, page, open, probe } = fixture;
    const assetsDir = path.join(tmp, 'projects', project.id, 'assets');
    await mkdir(assetsDir, { recursive: true });
    const mp4Path = path.join(assetsDir, 'clip1.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=5:size=640x360:rate=24',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        mp4Path,
      ],
      { stdio: 'ignore' },
    );

    // Both owners use the same relative path, with different source durations.
    const { project: source } = await handle.store.createProject({ name: 'Other footage' });
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x90:d=2:r=24',
      '-c:v', 'libx264', path.join(source.rootDir, 'assets/clip1.mp4'),
    ]);
    const now = new Date().toISOString();
    await handle.store.updateCanvas(project.id, canvas.id, {
      nodes: [
        {
          id: 'vid-1',
          type: 'video',
          position: { x: 80, y: 100 },
          data: {
            nodeType: 'video',
            status: 'completed',
            label: 'Shot 1',
            outputAssets: [
              {
                id: 'a1',
                kind: 'video',
                name: 'clip1.mp4',
                relativePath: 'assets/clip1.mp4',
                durationSec: 5,
                createdAt: now,
              },
            ],
          },
        },
        {
          id: 'ed-1',
          type: 'editor',
          position: { x: 460, y: 100 },
          data: {
            nodeType: 'editor',
            status: 'idle',
            label: 'Master Cut',
            aspectRatio: '16:9',
            resolution: '1080p',
            editorTimeline: {
              aspectRatio: '16:9',
              fps: 24,
              resolution: '1080p',
              clips: [
                {
                  id: 'c1',
                  label: 'Shot 1',
                  track: 'video',
                  kind: 'video',
                  assetPath: 'assets/clip1.mp4',
                  startSec: 0,
                  durationSec: 5,
                  trimStartSec: 0,
                  trimEndSec: 5,
                  speed: 1,
                  volume: 1,
                  muted: false,
                  brightness: 0,
                  contrast: 1,
                  saturation: 1,
                  filterPreset: 'none',
                  transitionIn: 'none',
                },
                {
                  id: 'c2', label: 'Other shot', track: 'video', kind: 'video',
                  sourceProjectId: source.id, assetPath: 'assets/clip1.mp4',
                  startSec: 5, durationSec: 5,
                },
              ],
              subtitles: [],
              burnSubtitles: false,
              keepClipAudio: true,
            },
          },
        },
      ],
      edges: [{ id: 'e1', source: 'vid-1', target: 'ed-1' }],
    });

    await open({ checkFills: true });
    const jumpBack = async () => {
      await page.click('button[aria-label="跳到结尾"],button[aria-label="Jump to end"]');
      await page.waitForSelector('.otv-ve-stage-layer video', { hidden: true });
      await page.click('button[aria-label="跳到开头"],button[aria-label="Jump to start"]');
      await page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>('.otv-ve-stage-layer video');
        return video?.duration === 5 && video.readyState >= 2;
      });
    };
    await jumpBack();
    probe.resolve();
    // The initial probe must replace the second clip's five-second fallback.
    await page.waitForFunction(() =>
      document.querySelector('.otv-ve-timecode-total')?.textContent === '00:07.00',
    );

    // A later metadata event must also leave the other project's duration alone.
    await jumpBack();
    const deadline = AbortSignal.timeout(8000);
    for (;;) {
      const saved = await handle.store.getCanvas(project.id, canvas.id);
      const clips = saved.nodes.find(n => n.id === 'ed-1')!.data.editorTimeline!.clips;
      if (clips[1].durationSec === 2) {
        assert.deepEqual(clips.map(c => [c.durationSec, c.sourceDurationSec]), [[5, 5], [2, 2]]);
        break;
      }
      await delay(50, undefined, { signal: deadline });
    }

    const expectedRatios: Record<string, number> = {
      '16:9': 16 / 9,
      '9:16': 9 / 16,
      '1:1': 1,
      '4:3': 4 / 3,
    };

    for (const [ar, expected] of Object.entries(expectedRatios)) {
      const clicked = await page.evaluate((text) => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-ve-seg-group button')].find(
          (b) => b.textContent?.trim() === text,
        );
        if (!btn) return false;
        btn.click();
        return true;
      }, ar);
      assert.ok(clicked, `Aspect button ${ar} should exist`);
      await page.waitForFunction(
        (targetAr) =>
          document.querySelector('.otv-ve-stage-frame')?.getAttribute('data-aspect') === targetAr,
        {},
        ar,
      );

      const metrics = await page.evaluate(() => {
        const hdr = document.querySelector<HTMLElement>('.otv-ve-header');
        const closeBtn = document.querySelector<HTMLElement>('[data-testid="close-video-editor-btn"]');
        const frame = document.querySelector<HTMLElement>('.otv-ve-stage-frame');
        const vid = document.querySelector<HTMLVideoElement>('.otv-ve-stage-layer video');
        return {
          paddingLeft: hdr ? Number.parseFloat(getComputedStyle(hdr).paddingLeft) : 0,
          closeLeft: closeBtn ? closeBtn.getBoundingClientRect().left : 0,
          frameW: frame ? frame.getBoundingClientRect().width : 0,
          frameH: frame ? frame.getBoundingClientRect().height : 0,
          vidW: vid ? vid.getBoundingClientRect().width : 0,
          vidH: vid ? vid.getBoundingClientRect().height : 0,
          readyState: vid?.readyState ?? 0,
          videoWidth: vid?.videoWidth ?? 0,
          videoHeight: vid?.videoHeight ?? 0,
        };
      });

      assert.ok(
        metrics.paddingLeft >= 84 && metrics.closeLeft >= 84,
        `Expected macOS traffic-light clearance >= 84px, got paddingLeft=${metrics.paddingLeft}, closeLeft=${metrics.closeLeft}`,
      );
      assert.ok(metrics.frameW > 100 && metrics.frameH > 100, `Frame collapsed for ${ar}`);
      assert.ok(
        Math.abs(metrics.frameW / metrics.frameH - expected) < 0.03,
        `Aspect ratio mismatch for ${ar}: got ${metrics.frameW}/${metrics.frameH}`,
      );
      assert.ok(metrics.vidW > 100 && metrics.vidH > 100, `Video box collapsed for ${ar}`);
      assert.ok(metrics.readyState >= 2 && metrics.videoWidth === 640 && metrics.videoHeight === 360);
    }

    const transition = '[data-testid="disclosure-transition"]';
    await page.click(transition + ' summary');
    await page.click(transition + ' .otv-select-trigger');
    await page.waitForSelector('[role="menu"]', { visible: true });
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="menu"]', { hidden: true });
    assert.ok(await page.$('[data-testid="video-editor-workbench"]'), 'Escape should only dismiss the menu');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="video-editor-workbench"]', { hidden: true });
  });
});
