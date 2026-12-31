import assert from 'node:assert/strict';
import type { Page } from 'puppeteer-core';
import { apiUrl } from '../../web/src/api/transport.ts';

export async function pickAndSaveAccountModel(page: Page, option: string, modelId: string) {
  // The picker updates optimistically. Keep the fixture alive until the
  // corresponding settings write has finished, including its atomic rename.
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith(apiUrl('/settings')) &&
      response.request().method() === 'PATCH' &&
      JSON.parse(response.request().postData() ?? '{}').defaultAgent?.modelId === modelId),
    page.click(option),
  ]);
  assert.ok(saved.ok(), `Saving the model choice returned ${saved.status()}`);
  await page.waitForSelector(`[data-testid="home-agent-picker"][data-value="${modelId}"]`);
}

export async function chooseAgentModel(page: Page, agentId: string, modelId: string) {
  await page.locator('[data-testid="home-agent-picker"]').click();
  await page.waitForSelector('.otv-picker-popover', { visible: true });
  await page.locator(`.otv-picker-popover [data-picker-agent="${agentId}"]`).click();
  const opt = `.otv-picker-popover [data-picker-model="${modelId}"]`;
  await page.waitForSelector(opt, { visible: true });
  await page.locator(opt).click();
  await page.waitForSelector(`[data-testid="home-agent-picker"][data-agent="${agentId}"][data-value="${modelId}"]`);
}

export async function runFocusedDockNode(page: Page, label: string, nodeId: string) {
  const sel = `[data-node-id="${nodeId}"] .otv-param-dock[data-catalog-state="ready"] [data-testid="dock-run-btn"]:enabled`;
  await page.waitForSelector(sel, { visible: true });
  // Selecting a node animates fitView; focus after draft-checking/catalog readiness and press Enter.
  await page.focus(sel);
  const ready = await page.evaluate(s => {
    const el = document.querySelector<HTMLButtonElement>(s);
    return {
      focused: el != null && document.activeElement === el,
      disabled: el?.disabled ?? null,
      inert: Boolean(el?.closest('[inert]')),
      catalog: el?.closest('.otv-param-dock')?.getAttribute('data-catalog-state') ?? null,
      active: document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName ?? null,
    };
  }, sel);
  assert.equal(ready.focused, true, `${label}: dock run button did not receive focus (${JSON.stringify(ready)})`);
  const target = `/nodes/${encodeURIComponent(nodeId)}/run`;
  const [response] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && res.url().endsWith(target)).catch(err => {
      throw new Error(`${label}: timed out waiting for POST ${target} (${JSON.stringify(ready)})`, { cause: err });
    }),
    page.keyboard.press('Enter'),
  ]);
  assert.equal(response.status(), 202);
  const { jobId, job } = await response.json();
  return page.evaluate(async ({ jobId, projectId }) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}?projectId=${encodeURIComponent(projectId)}`);
      const snapshot = await res.json();
      if (['completed', 'error', 'cancelled'].includes(snapshot.job.status)) return snapshot;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for node job');
  }, { jobId, projectId: job.projectId });
}
