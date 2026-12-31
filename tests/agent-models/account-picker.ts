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
