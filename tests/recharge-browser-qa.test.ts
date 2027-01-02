import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Page } from 'puppeteer-core';
import { buildFallbackPricingConfig } from '../shared/prism-pricing.ts';
import { resetPricingCmsCache } from '../server/pricing-cms.ts';
import { createServer } from './fixtures/server.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

function resolveChrome() {
  return [
    browserTestConfig.executablePath,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(file => file && existsSync(file));
}

function activeRepeatCampaign(now = Date.now()) {
  return {
    startsAt: new Date(now - 3_600_000).toISOString(),
    endsBefore: new Date(now + 86_400_000).toISOString(),
  };
}

async function readTransitionState(page: Page, extra?: Record<string, unknown>) {
  const dom = await page.evaluate(() => ({
    wallet: document.querySelector('.tv-wallet strong')?.textContent?.trim() ?? null,
    pack1: document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent?.trim() ?? null,
    pack4: document.querySelector('.tv-packs article:nth-child(4)')?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
    opened: document.documentElement.dataset.opened ?? null,
    successToast: document.querySelector('.otv-toast[data-variant="success"]')?.textContent?.trim() ?? null,
  })).catch(err => ({ domError: err instanceof Error ? err.message : String(err) }));
  return JSON.stringify({ ...dom, ...extra });
}

async function waitForTransition(
  page: Page,
  label: string,
  fn: () => unknown,
  extra?: () => Record<string, unknown>,
  timeout = 30_000,
) {
  try {
    await page.waitForFunction(fn, { timeout });
  } catch (err) {
    const state = await readTransitionState(page, extra?.());
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Timed out waiting for transition "${label}" (${detail}); state=${state}`, { cause: err });
  }
}

async function waitForPoll(
  promise: Promise<void>,
  label: string,
  timeoutMs = 10_000,
  describeState?: () => Promise<string>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Exceeded ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    const state = describeState ? await describeState() : 'unavailable';
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Timed out waiting for poll "${label}" (${detail}); state=${state}`, { cause: err });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test('OPEND-7747/7763/7764/7765: live mode switch, cross-workspace cancel, same-amount bonus change, foreground paid/not_started guard, and 401 session_expired_401 relogin', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-qa-r5-browser-'));
  const runtime = manageOpenDesignFixture(t, home);
  runtime.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off',
  });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'),
    configPath: path.join(home, 'studio.json'),
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await runtime.launchBrowser({ executablePath, headless: true });

  // Part 1: OPEND-7747 live direct -> console -> direct switch via reload and manual Refresh button.
  const modePage = await browser.newPage();
  await modePage.setRequestInterception(true);
  let mode: 'direct' | 'console' = 'direct';
  modePage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') {
      return void respond({ ...buildFallbackPricingConfig('prod', 'en'), source: 'prism', checkoutMode: mode });
    }
    if (target.pathname === '/api/account/status') {
      return void respond({ account: { signedIn: true, userId: 'u-1', workspaceId: 'A', accountScope: 'scope-mode' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 1000, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      if (mode === 'console') return void respond({ mode: 'intent', intentId: 'intent-switched-console' });
      return void respond({
        mode: 'direct',
        operationId: '11111111-2222-4333-8444-555555555512',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_mode_direct',
      });
    }
    void req.continue();
  });
  await modePage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await modePage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await modePage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  assert.equal(await modePage.$eval('.tv-packs article:nth-child(1) .tv-pay', el => el.textContent), 'Top up $20');

  // Switch to console and do an ordinary reload -> button switches to Open Recharge Window and opens intent URL.
  mode = 'console';
  await modePage.reload({ waitUntil: 'domcontentloaded' });
  await waitForTransition(
    modePage,
    'mode switch reload to console',
    () => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Open top-up window',
  );
  await modePage.click('.tv-packs article:nth-child(1) .tv-pay');
  await waitForTransition(
    modePage,
    'console mode intent checkout URL',
    () => document.documentElement.dataset.opened?.includes('intentId=intent-switched-console'),
  );

  // Switch back to direct and click manual Refresh (no page reload!) -> button flips back to Top up $20 and opens Stripe.
  mode = 'direct';
  await modePage.evaluate(() => { delete document.documentElement.dataset.opened; });
  await waitForTransition(
    modePage,
    'Part 1 manual refresh button enabled',
    () => Boolean(document.querySelector('.tv-wallet button:not(:disabled)')),
  );
  await modePage.click('.tv-wallet button');
  await waitForTransition(
    modePage,
    'manual refresh switch back to direct',
    () => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Top up $20',
  );
  await modePage.click('.tv-packs article:nth-child(1) .tv-pay');
  await waitForTransition(
    modePage,
    'direct mode Stripe checkout URL',
    () => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_mode_direct',
  );

  // Part 2: OPEND-7763 (A -> B -> A retains opA20 across rotating accountScope + same-amount bonus change cancels old op)
  //         & OPEND-7764 (foreground paid/not_started with unrelated +$0.01 balance bump does NOT false-toast credited).
  const wsPage = await browser.newPage();
  await wsPage.setRequestInterception(true);
  let activeWs: 'A' | 'B' = 'A';
  let scopeSeq = 1;
  let repeatEnabled = false;
  let wsBalanceA = 1000;
  let wsPollState: { paymentStatus: string; entitlementStatus: string } = { paymentStatus: 'paid', entitlementStatus: 'not_started' };
  const OP_A_20 = '11111111-2222-4333-8444-5555555555a1';
  const OP_B_40 = '11111111-2222-4333-8444-5555555555b1';
  const OP_A_100 = '11111111-2222-4333-8444-5555555555a2';
  const OP_A_200_1 = '11111111-2222-4333-8444-5555555555a3';
  const OP_A_200_2 = '11111111-2222-4333-8444-5555555555a4';
  const wsRecharges: Array<Record<string, unknown>> = [];
  let wsPollCount = 0;
  let wsPollSeen: PromiseWithResolvers<void> | undefined;
  const wsExtra = () => ({ wsPollCount });
  wsPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      return void respond({
        account: {
          signedIn: true,
          userId: 'u-1',
          email: 'owner@example.com',
          workspaceId: activeWs,
          accountScope: `scope-${activeWs}-${scopeSeq}`,
          workspaces: [
            { workspaceId: 'A', workspaceName: 'Studio A', workspaceType: 'personal', role: 'owner', isDefault: true },
            { workspaceId: 'B', workspaceName: 'Team B', workspaceType: 'team', role: 'owner', isDefault: false },
          ],
        },
      });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({
        workspaceId: activeWs,
        workspaceName: activeWs === 'A' ? 'Studio A' : 'Team B',
        balanceCents: activeWs === 'A' ? wsBalanceA : 500,
        canRecharge: true,
        ...(repeatEnabled ? { repeatCampaign: activeRepeatCampaign() } : {}),
      });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      const body = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>;
      wsRecharges.push(body);
      const count = wsRecharges.length;
      const opId = count === 1 ? OP_A_20 : count === 2 ? OP_B_40 : count === 3 ? OP_A_100 : count === 4 ? OP_A_200_1 : OP_A_200_2;
      return void respond({ mode: 'direct', operationId: opId, checkoutUrl: `https://checkout.stripe.com/c/pay/cs_ws_${count}` });
    }
    if (target.pathname.startsWith('/api/billing/recharge/') && req.method() === 'GET') {
      wsPollCount += 1;
      wsPollSeen?.resolve();
      const opId = target.pathname.split('/').pop();
      return void respond({ operationId: opId, ...wsPollState });
    }
    void req.continue();
  });
  await wsPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
    // Compress 5s/15s/30s/60s checkout polling delays so automatic switch-back polling settles quickly.
    const realDateNow = Date.now.bind(Date);
    let virtualOffset = 0;
    Date.now = () => realDateNow() + virtualOffset;
    const realSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const ms = typeof delay === 'number' ? delay : 0;
      if (ms >= 4_300 && ms <= 60_000) {
        return realSetTimeout(() => {
          virtualOffset += ms;
          if (typeof fn === 'function') fn(...args);
        }, 30);
      }
      return realSetTimeout(fn, delay, ...args);
    }) as typeof window.setTimeout;
  });
  await wsPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await wsPage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');

  // 1) Workspace A: create $20 -> OP_A_20
  await wsPage.click('.tv-packs article:nth-child(1) .tv-pay');
  await waitForTransition(
    wsPage,
    'workspace A $20 checkout (cs_ws_1)',
    () => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_ws_1',
    wsExtra,
  );

  // 2) Switch to Workspace B (with rotated accountScope) -> create $40 -> OP_B_40 (no previousOperationId)
  activeWs = 'B';
  scopeSeq += 1;
  await modePage.bringToFront();
  await wsPage.bringToFront();
  await waitForTransition(
    wsPage,
    'switch to workspace B wallet ($5.00)',
    () => document.querySelector('.tv-wallet strong')?.textContent?.includes('$5.00'),
    wsExtra,
  );
  await wsPage.click('.tv-packs article:nth-child(2) .tv-pay');
  await waitForTransition(
    wsPage,
    'workspace B $40 checkout (cs_ws_2)',
    () => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_ws_2',
    wsExtra,
  );
  assert.equal(wsRecharges[1]?.previousOperationId, undefined);

  // 3) Switch back to Workspace A (new rotated accountScope) -> click $100 -> MUST pass previousOperationId=OP_A_20!
  activeWs = 'A';
  scopeSeq += 1;
  await modePage.bringToFront();
  await wsPage.bringToFront();
  await waitForTransition(
    wsPage,
    'switch back to workspace A wallet ($10.00)',
    () => document.querySelector('.tv-wallet strong')?.textContent?.includes('$10.00'),
    wsExtra,
  );
  await wsPage.click('.tv-packs article:nth-child(3) .tv-pay');
  await waitForTransition(
    wsPage,
    'workspace A $100 checkout (cs_ws_3)',
    () => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_ws_3',
    wsExtra,
  );
  assert.equal(wsRecharges[2]?.previousOperationId, OP_A_20);

  // 4) Same amount $200: first with 0 bonus -> OP_A_200_1, then repeat campaign turns on (+$20 / 2000 cents) ->
  //    clicking $200 again must NOT reuse clientOperationId and MUST cancel OP_A_200_1!
  await wsPage.click('.tv-packs article:nth-child(4) .tv-pay');
  await waitForTransition(
    wsPage,
    'workspace A $200 baseline checkout (cs_ws_4)',
    () => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_ws_4',
    wsExtra,
  );
  assert.equal(wsRecharges[3]?.expectedBonusCents, 0);
  repeatEnabled = true;
  await waitForTransition(
    wsPage,
    'repeat campaign refresh button enabled',
    () => Boolean(document.querySelector('.tv-wallet button:not(:disabled)')),
    wsExtra,
  );
  await wsPage.click('.tv-wallet button');
  await waitForTransition(
    wsPage,
    'repeat campaign +$20 bonus render',
    () => document.querySelector('.tv-packs article:nth-child(4)')?.textContent?.includes('+$20'),
    wsExtra,
  );
  await wsPage.click('.tv-packs article:nth-child(4) .tv-pay');
  await waitForTransition(
    wsPage,
    'workspace A $200 bonus checkout (cs_ws_5)',
    () => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_ws_5',
    wsExtra,
  );
  assert.equal(wsRecharges[4]?.expectedBonusCents, 2000);
  assert.equal(wsRecharges[4]?.previousOperationId, OP_A_200_1);
  assert.notEqual(wsRecharges[4]?.clientOperationId, wsRecharges[3]?.clientOperationId);

  // 5) OPEND-7764 foreground guard + P2-1 switch-back fast polling recovery:
  //    OP_A_200_2 stays paid/not_started while wallet independently bumps $10.00 -> $10.01 (no false credited toast).
  wsBalanceA = 1001;
  wsPollCount = 0;
  wsPollSeen = Promise.withResolvers<void>();
  await modePage.bringToFront();
  await wsPage.bringToFront();
  await waitForTransition(
    wsPage,
    'workspace A wallet bump to $10.01',
    () => document.querySelector('.tv-wallet strong')?.textContent?.includes('$10.01'),
    wsExtra,
  );
  await waitForPoll(
    wsPollSeen.promise,
    'foreground paid/not_started recharge status poll',
    10_000,
    () => readTransitionState(wsPage, wsExtra()),
  );
  assert.ok(wsPollCount >= 1);
  assert.equal(await wsPage.$('.otv-toast[data-variant="success"]'), null);

  // Switch A -> B -> A while OP_A_200_2 is paid/not_started; once back on A, automatic fast polling (no extra focus/blur)
  // must observe the subsequent paid + applied transition and show the credited toast.
  activeWs = 'B';
  scopeSeq += 1;
  await modePage.bringToFront();
  await wsPage.bringToFront();
  await waitForTransition(
    wsPage,
    'switch to workspace B before recovery ($5.00)',
    () => document.querySelector('.tv-wallet strong')?.textContent?.includes('$5.00'),
    wsExtra,
  );

  let switchBackPolls = 0;
  activeWs = 'A';
  scopeSeq += 1;
  wsPage.removeAllListeners('request');
  wsPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      return void respond({
        account: {
          signedIn: true, userId: 'u-1', email: 'owner@example.com',
          workspaceId: 'A', accountScope: `scope-A-${scopeSeq}`,
        },
      });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: wsBalanceA, canRecharge: true });
    }
    if (target.pathname === `/api/billing/recharge/${OP_A_200_2}` && req.method() === 'GET') {
      switchBackPolls += 1;
      if (switchBackPolls >= 2) {
        wsBalanceA = 21001;
        return void respond({ operationId: OP_A_200_2, paymentStatus: 'paid', entitlementStatus: 'applied' });
      }
      return void respond({ operationId: OP_A_200_2, paymentStatus: 'paid', entitlementStatus: 'not_started' });
    }
    void req.continue();
  });
  await modePage.bringToFront();
  await wsPage.bringToFront();
  await waitForTransition(
    wsPage,
    'switch-back recovery credited success toast',
    () => Boolean(document.querySelector('.otv-toast[data-variant="success"]')),
    () => ({ wsPollCount, switchBackPolls }),
  );
  await waitForTransition(
    wsPage,
    'switch-back recovery wallet ($210.01)',
    () => document.querySelector('.tv-wallet strong')?.textContent?.includes('$210.01'),
    () => ({ wsPollCount, switchBackPolls }),
  );
  assert.ok(switchBackPolls >= 2);

  // Part 3: OPEND-7765 — wallet 401 "Sign in again" sends hookId='session_expired_401' and reloads wallet after async login,
  //         while signed-out guest pack click still sends hookId='pricing_modal_signin'.
  const authPage = await browser.newPage();
  await authPage.setRequestInterception(true);
  let authPhase: 'expired' | 'pending' | 'refreshed' | 'guest' = 'expired';
  const loginHooks: string[] = [];
  const guestLoginSeen = Promise.withResolvers<void>();
  authPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      if (authPhase === 'expired') {
        return void respond({ account: { signedIn: true, userId: 'u-1', workspaceId: 'A', accountScope: 'scope-expired' } });
      }
      if (authPhase === 'pending') {
        authPhase = 'refreshed';
        return void respond({
          account: { signedIn: false, connectorInstalled: true, loginPending: true, loginId: 'login-401', authUrl: 'https://open-design.ai/cloud/login?reauth=1' },
        });
      }
      if (authPhase === 'guest') {
        return void respond({ account: { signedIn: false, connectorInstalled: true } });
      }
      return void respond({ account: { signedIn: true, connectorInstalled: true, userId: 'u-1', workspaceId: 'A', accountScope: 'scope-refreshed' } });
    }
    if (target.pathname === '/api/account/login' && req.method() === 'POST') {
      const body = JSON.parse(req.postData() ?? '{}') as { hookId?: string };
      if (body.hookId) loginHooks.push(body.hookId);
      if (authPhase === 'expired') {
        authPhase = 'pending';
        return void respond({
          account: { signedIn: false, connectorInstalled: true, loginPending: true, loginId: 'login-401', authUrl: 'https://open-design.ai/cloud/login?reauth=1' },
        });
      }
      if (authPhase === 'guest') guestLoginSeen.resolve();
      return void respond({
        account: { signedIn: false, connectorInstalled: true, loginPending: true, loginId: 'login-guest', authUrl: 'https://open-design.ai/cloud/login?guest=1' },
      });
    }
    if (target.pathname === '/api/billing/balance') {
      if (req.headers()['x-opentv-account-scope'] === 'scope-expired') {
        return void respond({ error: 'wallet_unavailable' }, 401);
      }
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 4500, canRecharge: true });
    }
    void req.continue();
  });
  await authPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await authPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await authPage.waitForSelector('.tv-warning button');
  await authPage.click('.tv-warning button');
  await authPage.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $45.00');
  assert.equal(loginHooks[0], 'session_expired_401');

  // Guest clicking a recharge pack still uses hookId='pricing_modal_signin'.
  authPhase = 'guest';
  await authPage.reload({ waitUntil: 'domcontentloaded' });
  await authPage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  await authPage.click('.tv-packs article:nth-child(1) .tv-pay');
  await guestLoginSeen.promise;
  assert.equal(loginHooks[1], 'pricing_modal_signin');

  // Part 4: Seam Gap 2 browser check — already_paid with awaiting_payment/not_started keeps tracking & shows info toast (no success toast).
  const asyncPage = await browser.newPage();
  await asyncPage.setRequestInterception(true);
  const OP_ASYNC = '11111111-2222-4333-8444-5555555555c1';
  let asyncStep = 0;
  let asyncPolls = 0;
  asyncPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      return void respond({ account: { signedIn: true, userId: 'u-1', workspaceId: 'A', accountScope: 'scope-async' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 1000, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      asyncStep += 1;
      if (asyncStep === 1) {
        return void respond({ mode: 'direct', operationId: OP_ASYNC, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_async' });
      }
      return void respond({ mode: 'already_paid', operationId: OP_ASYNC, paymentStatus: 'awaiting_payment', entitlementStatus: 'not_started' });
    }
    if (target.pathname === `/api/billing/recharge/${OP_ASYNC}` && req.method() === 'GET') {
      asyncPolls += 1;
      return void respond({ operationId: OP_ASYNC, paymentStatus: 'awaiting_payment', entitlementStatus: 'not_started' });
    }
    void req.continue();
  });
  await asyncPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await asyncPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await asyncPage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  await asyncPage.click('.tv-packs article:nth-child(1) .tv-pay');
  await asyncPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_async');
  await asyncPage.evaluate(() => { delete document.documentElement.dataset.opened; });
  await asyncPage.click('.tv-packs article:nth-child(2) .tv-pay');
  await asyncPage.waitForFunction(() =>
    /Payment is being confirmed/.test(document.querySelector('.otv-toast[data-variant="info"]')?.textContent ?? ''));
  assert.equal(await asyncPage.$('.otv-toast[data-variant="success"]'), null);
  assert.equal(await asyncPage.evaluate(() => document.documentElement.dataset.opened), undefined);
  assert.ok(asyncPolls >= 1);
});

test('QA #7839697784: restarted app auto-resumes short-cycle polling and manual Refresh bypasses 30s sidecar throttle via ?reconcile=1', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const OP_RESTART = '11111111-2222-4333-8444-555555555784';
  const CLIENT_RESTART = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeee784';
  const workspace = {
    workspaceId: 'ws-r',
    activeWorkspaceId: 'ws-r',
    workspaceName: 'Restart Studio',
    lifecycleState: 'active',
    permissions: { canManageBilling: true },
    workspaceMemberId: 'member-r',
    role: 'owner',
    workspaceType: 'personal',
    isDefault: true,
  };

  for (const mode of ['auto_5s_poll', 'manual_refresh_bypass'] as const) {
    const home = await mkdtemp(path.join(os.tmpdir(), `opentv-qa-restart-${mode}-`));
    const runtime = manageOpenDesignFixture(t, home);
    runtime.setEnvironment({
      HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
      PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
      OPENTV_PRISM_ENV: 'off',
    });
    await writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({ profiles: { prod: { controlKey: 'mock-key', user: { id: 'owner-r', name: 'Owner' } } } }),
    );
    await writeFile(
      path.join(home, 'pending-recharge.json'),
      JSON.stringify({
        entries: [{
          workspaceId: 'ws-r',
          operationId: OP_RESTART,
          clientOperationId: CLIENT_RESTART,
          amountUsd: 20,
          expectedBonusCents: 0,
          updatedAt: Date.now(),
        }],
      }),
    );

    let amrStatusChecks = 0;
    let paidOnAmr = false;
    let balanceUsd = '0.0000';
    const nativeFetch = globalThis.fetch;
    const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const parsed = new URL(req.url);
      if (parsed.hostname === '127.0.0.1') return nativeFetch(req);
      if (parsed.hostname === 'amr-api.open-design.ai') {
        if (parsed.pathname === '/api/v1/workspaces') return Response.json({ items: [workspace] });
        if (parsed.pathname.endsWith('/current')) return Response.json(workspace);
        if (parsed.pathname.endsWith('/billing/snapshot')) {
          return Response.json({
            ...workspace,
            wallet: { balanceUsd },
            apiWallet: { enabled: true, balanceUsd },
            plan: { tier: 'free' },
            permissions: { canRecharge: true },
          });
        }
        if (parsed.pathname.endsWith(`/billing/desktop-recharges/${OP_RESTART}`) && req.method === 'GET') {
          amrStatusChecks += 1;
          if (paidOnAmr) {
            balanceUsd = '20.0000';
            return Response.json({
              operation: { operationId: OP_RESTART, paymentStatus: 'paid', entitlementStatus: 'applied' },
            });
          }
          return Response.json({
            operation: { operationId: OP_RESTART, paymentStatus: 'awaiting_payment', entitlementStatus: 'pending' },
          });
        }
      }
      return new Response(null, { status: 404 });
    });

    const studio = await createServer({
      projectsDir: path.join(home, 'projects'),
      configPath: path.join(home, 'config.json'),
      templatesPath: path.join(home, 'templates.json'),
      enableWatcher: false,
      writeRuntimeState: false,
    });
    runtime.trackStudio(studio);
    const { url } = await studio.listen(0, '127.0.0.1');
    const browser = await runtime.launchBrowser({ executablePath, headless: true });
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    const seenBalanceUrls: string[] = [];
    page.on('request', req => {
      const target = new URL(req.url());
      if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
      if (target.pathname === '/api/pricing/go') {
        return void req.respond({ contentType: 'application/json', body: '[]' });
      }
      if (target.pathname === '/api/models') {
        return void req.respond({ contentType: 'application/json', body: JSON.stringify({ models: [] }) });
      }
      if (target.pathname === '/api/billing/balance') {
        seenBalanceUrls.push(target.pathname + target.search);
      }
      void req.continue();
    });

    if (mode === 'auto_5s_poll') {
      await page.evaluateOnNewDocument(() => {
        const realDateNow = Date.now.bind(Date);
        let virtualOffset = 0;
        Date.now = () => realDateNow() + virtualOffset;
        const realSetTimeout = window.setTimeout.bind(window);
        window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
          const ms = typeof delay === 'number' ? delay : 0;
          if (ms >= 4_300 && ms <= 60_000) {
            return realSetTimeout(() => {
              virtualOffset += ms;
              if (typeof fn === 'function') fn(...args);
            }, 60);
          }
          return realSetTimeout(fn, delay, ...args);
        }) as typeof window.setTimeout;
      });
    }

    await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $0.00');
    assert.equal(amrStatusChecks, 1);

    // Order settles on AMR (no webhook, still inside the 30s sidecar throttle window).
    paidOnAmr = true;

    if (mode === 'auto_5s_poll') {
      // Short-cycle 5s polling must settle without needing manual Refresh or waiting 5 minutes.
      await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $20.00');
      await page.waitForSelector('.otv-toast[data-variant="success"]');
      assert.ok(amrStatusChecks >= 2);
    } else {
      // Clicking manual Refresh immediately inside the 30s window sends ?reconcile=1 and settles immediately.
      await page.click('.tv-wallet .tv-refresh');
      await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $20.00');
      await page.waitForSelector('.otv-toast[data-variant="success"]');
      assert.ok(seenBalanceUrls.includes('/api/billing/balance?reconcile=1'));
      assert.equal(amrStatusChecks, 2);
    }
    fetchMock.mock.restore();
  }
});

test('QA #7839698184, #7839698505, and bonusOverrides / custom validation UI safeguards', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-qa-ui-safeguards-'));
  const runtime = manageOpenDesignFixture(t, home);
  runtime.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off',
  });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'),
    configPath: path.join(home, 'studio.json'),
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await runtime.launchBrowser({ executablePath, headless: true });

  // Part A: QA #7839698184 — Polling & already_paid credit toast truthfulness on 503 / 401 / 200 balance refresh.
  const focusHelperPage = await browser.newPage();
  for (const flow of ['polling', 'already_paid'] as const) {
    for (const balanceOutcome of [503, 401, 200] as const) {
      const page = await browser.newPage();
      await page.setRequestInterception(true);
      const OP_TOAST = '11111111-2222-4333-8444-555555555814';
      let creditTriggered = false;
      let balanceAfterCredit = false;
      page.on('request', req => {
        const target = new URL(req.url());
        const respond = (data: unknown, status = 200) =>
          req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
        if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
        if (target.pathname === '/api/pricing/go') return void respond([]);
        if (target.pathname === '/api/models') return void respond({ models: [] });
        if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
        if (target.pathname === '/api/account/status') {
          return void respond({ account: { signedIn: true, userId: 'u-toast', workspaceId: 'A', accountScope: 'scope-toast' } });
        }
        if (target.pathname === '/api/billing/balance') {
          if (balanceAfterCredit) {
            if (balanceOutcome === 503) return void respond({ error: 'wallet_unavailable' }, 503);
            if (balanceOutcome === 401) return void respond({ error: 'wallet_unavailable' }, 401);
            return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 3000, canRecharge: true });
          }
          return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 1000, canRecharge: true });
        }
        if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
          if (flow === 'already_paid') {
            balanceAfterCredit = true;
            return void respond({
              mode: 'already_paid',
              operationId: OP_TOAST,
              paymentStatus: 'paid',
              entitlementStatus: 'applied',
            });
          }
          return void respond({
            mode: 'direct',
            operationId: OP_TOAST,
            checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_toast_poll',
          });
        }
        if (target.pathname === `/api/billing/recharge/${OP_TOAST}` && req.method() === 'GET') {
          if (creditTriggered) {
            balanceAfterCredit = true;
            return void respond({ operationId: OP_TOAST, paymentStatus: 'paid', entitlementStatus: 'applied' });
          }
          return void respond({ operationId: OP_TOAST, paymentStatus: 'awaiting_payment', entitlementStatus: 'not_started' });
        }
        void req.continue();
      });
      await page.evaluateOnNewDocument(() => {
        Object.assign(window, { __OPENTV_DESKTOP__: {
          platform: 'darwin',
          openExternal: async () => ({ ok: true }),
        } });
      });

      await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $10.00');

      await page.click('.tv-packs article:nth-child(1) .tv-pay');
      if (flow === 'polling') {
        creditTriggered = true;
        await focusHelperPage.bringToFront();
        await page.bringToFront();
      }

      if (balanceOutcome === 200) {
        await page.waitForSelector('.otv-toast[data-variant="success"]');
        const text = await page.$eval('.otv-toast[data-variant="success"]', el => el.textContent ?? '');
        assert.match(text, /Top-up credited\. Your balance has been updated\./);
        await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $30.00');
      } else {
        await page.waitForSelector('.otv-toast[data-variant="info"]');
        const text = await page.$eval('.otv-toast[data-variant="info"]', el => el.textContent ?? '');
        assert.match(text, /Top-up credited/);
        assert.doesNotMatch(text, /Your balance has been updated/);
        assert.equal(await page.$('.otv-toast[data-variant="success"]'), null);
        if (balanceOutcome === 503) {
          await page.waitForFunction(() => document.querySelector('.tv-warning')?.textContent?.includes('Couldn’t refresh your balance'));
          assert.equal(await page.$eval('.tv-wallet strong', el => el.textContent), 'API Wallet · $10.00');
        } else {
          await page.waitForFunction(() => document.querySelector('.tv-warning')?.textContent?.includes('Your session has expired'));
          assert.equal(await page.$eval('.tv-wallet strong', el => el.textContent), 'API Wallet · —');
        }
      }
      await page.close();
    }
  }

  // Part B: QA #7839698505 — Clicking top-up syncs console <-> direct button text immediately with zero reload or manual refresh.
  {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    let remoteMode: 'console' | 'direct' = 'console';
    let configCalls = 0;
    let configRefreshSeen: PromiseWithResolvers<void> | undefined;
    const configQueries: string[] = [];
    page.on('request', req => {
      const target = new URL(req.url());
      const respond = (data: unknown, status = 200) =>
        req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
      if (target.pathname === '/api/pricing/go') return void respond([]);
      if (target.pathname === '/api/models') return void respond({ models: [] });
      if (target.pathname === '/api/pricing/config') {
        configCalls += 1;
        configQueries.push(target.search);
        configRefreshSeen?.resolve();
        return void respond({ ...buildFallbackPricingConfig('prod', 'en'), source: 'prism', checkoutMode: remoteMode });
      }
      if (target.pathname === '/api/account/status') {
        return void respond({ account: { signedIn: true, userId: 'u-sync', workspaceId: 'A', accountScope: 'scope-sync' } });
      }
      if (target.pathname === '/api/billing/balance') {
        return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 1000, canRecharge: true });
      }
      if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
        if (remoteMode === 'direct') {
          return void respond({
            mode: 'direct',
            operationId: '11111111-2222-4333-8444-555555555850',
            checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_sync_direct',
          });
        }
        return void respond({ mode: 'intent', intentId: 'intent-sync-console' });
      }
      void req.continue();
    });
    await page.evaluateOnNewDocument(() => {
      Object.assign(window, { __OPENTV_DESKTOP__: {
        platform: 'darwin',
        openExternal: async (link: string) => {
          document.documentElement.dataset.opened = link;
          return { ok: true };
        },
      } });
    });

    // Cold start on / makes 0 /api/pricing/config calls until Pricing mounts, and SPA remount keeps console without refresh=true.
    await page.goto(url + '/?lang=en', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="nav-pricing"]');
    assert.equal(configCalls, 0);
    await page.click('[data-testid="nav-pricing"]');
    await page.waitForFunction(() =>
      document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Open top-up window');
    assert.equal(configCalls, 1);
    assert.equal(configQueries[0]?.includes('refresh=true'), false);
    await page.click('[data-testid="nav-home"]');
    await page.waitForSelector('[data-testid="home-view"]');
    await page.click('[data-testid="nav-pricing"]');
    await page.waitForSelector('.tv-packs article:nth-child(1) .tv-pay');
    assert.equal(await page.$eval('.tv-packs article:nth-child(1) .tv-pay', el => el.textContent), 'Open top-up window');
    assert.equal(configCalls, 2);
    assert.equal(configQueries[1]?.includes('refresh=true'), false);

    // Remote switches console -> direct while page stays open; click $20 -> Stripe opens AND button immediately flips to "Top up $20".
    remoteMode = 'direct';
    const beforeCalls = configCalls;
    configRefreshSeen = Promise.withResolvers<void>();
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await waitForTransition(
      page,
      'Part B console->direct Stripe checkout URL',
      () => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_sync_direct',
      () => ({ configCalls, beforeCalls }),
    );
    await waitForTransition(
      page,
      'Part B console->direct button text',
      () => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Top up $20',
      () => ({ configCalls, beforeCalls }),
    );
    await waitForPoll(
      configRefreshSeen.promise,
      'Part B /api/pricing/config refresh after console->direct sync',
      10_000,
      () => readTransitionState(page, { configCalls, beforeCalls }),
    );
    assert.ok(configCalls > beforeCalls);

    // Reverse: direct -> console while page stays open; click $20 -> intent opens AND button immediately flips to "Open top-up window".
    remoteMode = 'console';
    await page.evaluate(() => { delete document.documentElement.dataset.opened; });
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await page.waitForFunction(() => document.documentElement.dataset.opened?.includes('intentId=intent-sync-console'));
    await page.waitForFunction(() =>
      document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Open top-up window');
    await page.close();
  }

  // Part C: bonusOverrides survives concurrent 1-cent debit & manual Refresh + custom validation / dynamic threshold / half-dollar usd().
  {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    let balanceCents = 1000;
    let firstRechargeAttempt = true;
    const postedRecharges: Array<Record<string, unknown>> = [];
    page.on('request', req => {
      const target = new URL(req.url());
      const respond = (data: unknown, status = 200) =>
        req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
      if (target.pathname === '/api/pricing/go') return void respond([]);
      if (target.pathname === '/api/models') return void respond({ models: [] });
      if (target.pathname === '/api/pricing/config') {
        return void respond({ ...buildFallbackPricingConfig('off', 'en'), largeAmountThresholdUsd: 2500 });
      }
      if (target.pathname === '/api/account/status') {
        return void respond({ account: { signedIn: true, userId: 'u-bonus', workspaceId: 'A', accountScope: 'scope-bonus' } });
      }
      if (target.pathname === '/api/billing/balance') {
        return void respond({
          workspaceId: 'A',
          workspaceName: 'Studio A',
          balanceCents,
          canRecharge: true,
          firstTopUp: true,
          firstRechargeMaxUsd: 300,
          bonusCents: { 40: 1050 },
        });
      }
      if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
        const body = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>;
        postedRecharges.push(body);
        if (firstRechargeAttempt) {
          firstRechargeAttempt = false;
          // Simulate concurrent 1-cent debit happening right as 409 offer_changed triggers refresh!
          balanceCents = 999;
          return void respond({ error: 'offer_changed', actualBonusCents: 500 }, 409);
        }
        return void respond({
          mode: 'direct',
          operationId: '11111111-2222-4333-8444-555555555999',
          checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_bonus_retry_ok',
        });
      }
      void req.continue();
    });
    await page.evaluateOnNewDocument(() => {
      Object.assign(window, { __OPENTV_DESKTOP__: {
        platform: 'darwin',
        openExternal: async (link: string) => {
          document.documentElement.dataset.opened = link;
          return { ok: true };
        },
      } });
    });

    await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');

    // Dynamic sales threshold ($2,500), half-dollar formatting (+$10.50 / Receive $50.50), and above-cap card hides sub-caption.
    await waitForTransition(
      page,
      'Part C dynamic sales threshold ($2,500)',
      () => Boolean(document.querySelector('.tv-sales')?.textContent?.includes('$2,500')),
    );
    assert.match(await page.$eval('.tv-sales', el => el.textContent ?? ''), /\$2,500/);
    const card40Text = await page.$eval('.tv-packs article:nth-child(2)', el => el.textContent ?? '');
    assert.match(card40Text, /\+\$10\.50/);
    assert.match(card40Text, /Receive \$50\.50/);
    const card400Text = await page.$eval('.tv-packs article:nth-child(5)', el => el.textContent ?? '');
    assert.doesNotMatch(card400Text, /Before bonuses|Receive/);

    // Custom input rejects leading zero ("020") and > MAX_CUSTOM_RECHARGE_USD ("1000000"), accepts "20".
    await page.$eval('#tv-amount', el => { (el as HTMLInputElement).select(); });
    await page.type('#tv-amount', '020');
    assert.equal(await page.$eval('#tv-amount', el => el.getAttribute('aria-invalid')), 'true');
    assert.equal(await page.$eval('.tv-custom .tv-pay', el => (el as HTMLButtonElement).disabled), true);
    await page.$eval('#tv-amount', el => { (el as HTMLInputElement).select(); });
    await page.type('#tv-amount', '1000000');
    assert.equal(await page.$eval('#tv-amount', el => el.getAttribute('aria-invalid')), 'true');
    assert.equal(await page.$eval('.tv-custom .tv-pay', el => (el as HTMLButtonElement).disabled), true);

    // 409 offer_changed { actualBonusCents: 500 } survives concurrent 1-cent debit AND manual Refresh!
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await page.waitForSelector('.tv-packs article:nth-child(1) [role="alert"]');
    await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $9.99');
    assert.match(await page.$eval('.tv-packs article:nth-child(1)', el => el.textContent ?? ''), /\+\$5 /);

    // Manual Refresh clears the inline error banner AND retains the +$5 bonusOverride!
    await page.click('.tv-wallet .tv-refresh');
    await page.waitForSelector('.tv-packs article:nth-child(1) [role="alert"]', { hidden: true });
    assert.match(await page.$eval('.tv-packs article:nth-child(1)', el => el.textContent ?? ''), /\+\$5 /);

    // Retrying $20 sends expectedBonusCents: 500 and succeeds in 1 click.
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_bonus_retry_ok');
    assert.equal(postedRecharges[0]?.expectedBonusCents, 1000);
    assert.equal(postedRecharges[1]?.expectedBonusCents, 500);
    await page.close();
  }

  // Part D: Review P2 #3 — optimistic checkoutMode sync works even when /api/pricing/config returns 503 (fallback -> console AND console -> direct -> console).
  {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    let configStatus: 200 | 503 = 503;
    let rechargeMode: 'intent' | 'direct' = 'intent';
    page.on('request', req => {
      const target = new URL(req.url());
      const respond = (data: unknown, status = 200) =>
        req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
      if (target.pathname === '/api/pricing/go') return void respond([]);
      if (target.pathname === '/api/models') return void respond({ models: [] });
      if (target.pathname === '/api/pricing/config') {
        if (configStatus === 503) return void respond({ error: 'unavailable' }, 503);
        return void respond({ ...buildFallbackPricingConfig('prod', 'en'), source: 'prism', checkoutMode: 'console' });
      }
      if (target.pathname === '/api/account/status') {
        return void respond({ account: { signedIn: true, userId: 'u-p2-3', workspaceId: 'A', accountScope: 'scope-p2-3' } });
      }
      if (target.pathname === '/api/billing/balance') {
        return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 1000, canRecharge: true });
      }
      if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
        if (rechargeMode === 'intent') return void respond({ mode: 'intent', intentId: 'intent-p2-3' });
        return void respond({
          mode: 'direct',
          operationId: '11111111-2222-4333-8444-555555555203',
          checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_p2_3_direct',
        });
      }
      void req.continue();
    });
    await page.evaluateOnNewDocument(() => {
      Object.assign(window, { __OPENTV_DESKTOP__: {
        platform: 'darwin',
        openExternal: async (link: string) => {
          document.documentElement.dataset.opened = link;
          return { ok: true };
        },
      } });
    });

    // 1) Initial /pricing/config returns 503 (fallback direct) -> click $20 returns intent -> button MUST flip to "Open top-up window".
    await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Top up $20');
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await page.waitForFunction(() => document.documentElement.dataset.opened?.includes('intentId=intent-p2-3'));
    await page.waitForFunction(() => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Open top-up window');

    // 2) Reload with 200 console, then /pricing/config returns 503 during console -> direct -> console -> must NOT stick on direct!
    configStatus = 200;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Open top-up window');
    configStatus = 503;
    rechargeMode = 'direct';
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await page.waitForFunction(() => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Top up $20');
    rechargeMode = 'intent';
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await page.waitForFunction(() => document.querySelector('.tv-packs article:nth-child(1) .tv-pay')?.textContent === 'Open top-up window');
    await page.close();
  }

  // Part E: Review P2 #4 — settledCreditOperationId clears an in-flight attemptOrder (operationId: undefined) after dropped response.
  {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    const OP_20 = '11111111-2222-4333-8444-555555555204';
    const OP_40 = '11111111-2222-4333-8444-555555555205';
    let postCount = 0;
    let settleOnReconcile = false;
    const postedBodies: Array<Record<string, unknown>> = [];
    page.on('request', req => {
      const target = new URL(req.url());
      const respond = (data: unknown, status = 200) =>
        req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
      if (target.pathname === '/api/pricing/go') return void respond([]);
      if (target.pathname === '/api/models') return void respond({ models: [] });
      if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
      if (target.pathname === '/api/account/status') {
        return void respond({ account: { signedIn: true, userId: 'u-p2-4', workspaceId: 'A', accountScope: 'scope-p2-4' } });
      }
      if (target.pathname === '/api/billing/balance') {
        if (settleOnReconcile && target.searchParams.get('reconcile') === '1') {
          settleOnReconcile = false;
          return void respond({
            workspaceId: 'A',
            workspaceName: 'Studio A',
            balanceCents: 5000,
            canRecharge: true,
            settledCreditOperationId: OP_40,
          });
        }
        return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 1000, canRecharge: true });
      }
      if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
        postCount += 1;
        postedBodies.push(JSON.parse(req.postData() ?? '{}') as Record<string, unknown>);
        if (postCount === 1) {
          return void respond({ mode: 'direct', operationId: OP_20, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_p2_4_20' });
        }
        if (postCount === 2) {
          return void req.abort('failed');
        }
        return void respond({ mode: 'direct', operationId: '11111111-2222-4333-8444-555555555206', checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_p2_4_40_new' });
      }
      void req.continue();
    });
    await page.evaluateOnNewDocument(() => {
      Object.assign(window, { __OPENTV_DESKTOP__: {
        platform: 'darwin',
        openExternal: async (link: string) => {
          document.documentElement.dataset.opened = link;
          return { ok: true };
        },
      } });
    });

    await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
    // 1) $20 -> OP_20
    await page.click('.tv-packs article:nth-child(1) .tv-pay');
    await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_p2_4_20');
    // 2) $40 -> dropped network response (leaves attemptOrder with operationId=undefined, pendingCancelOperationId=OP_20)
    await page.click('.tv-packs article:nth-child(2) .tv-pay');
    await page.waitForSelector('.tv-packs article:nth-child(2) [role="alert"]');
    // 3) Manual Refresh settles OP_40 via settledCreditOperationId -> clears activeOrdersRef & shows credited toast.
    settleOnReconcile = true;
    await page.click('.tv-wallet .tv-refresh');
    await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $50.00');
    await page.waitForSelector('.otv-toast[data-variant="success"]');
    // 4) Next $40 click MUST generate a brand-new clientOperationId and carry NO stale previousOperationId!
    await page.click('.tv-packs article:nth-child(2) .tv-pay');
    await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_p2_4_40_new');
    assert.notEqual(postedBodies[2]?.clientOperationId, postedBodies[1]?.clientOperationId);
    assert.equal(postedBodies[2]?.previousOperationId, undefined);
    await page.close();
  }
});
