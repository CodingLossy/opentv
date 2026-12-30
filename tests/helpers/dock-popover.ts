import assert from 'node:assert/strict';
import type { Page } from 'puppeteer-core';

// Canvas auto-fit can move the dock between Puppeteer's hit test and mouse dispatch.
export async function clickVisibleElement(
  page: Page,
  selector: string,
  description: string,
): Promise<void> {
  const clicked = await page.evaluate((sel: string) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el || (el instanceof HTMLButtonElement && el.disabled) || !el.checkVisibility()) return false;
    el.click();
    return true;
  }, selector);
  assert.ok(clicked, `Expected a visible, enabled ${description}`);
}

export async function openDockPopoverTarget(
  page: Page,
  popoverSelector: string,
  targetSelector: string,
  label: string,
): Promise<void> {
  await clickVisibleElement(page, '[data-testid="dock-params-btn"]', `parameters button before ${label}`);
  try {
    await page.waitForSelector(popoverSelector, { visible: true });
    await page.waitForSelector(targetSelector, { visible: true });
  } catch (error) {
    if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
    const diag = await page.evaluate((sel: string) => {
      const popover = document.querySelector<HTMLElement>(sel);
      const dock = document.querySelector<HTMLElement>('.otv-param-dock');
      const voices = [...document.querySelectorAll<HTMLElement>(sel + ' .otv-chip[title]')]
        .map(el => el.getAttribute('title'));
      return {
        popoverPresent: Boolean(popover),
        popoverVisible: Boolean(popover?.checkVisibility()),
        catalogState: dock?.getAttribute('data-catalog-state') ?? 'unknown',
        voices,
      };
    }, popoverSelector);
    assert.fail(
      `Timed out waiting for ${label} (popoverPresent=${diag.popoverPresent}, popoverVisible=${diag.popoverVisible}, catalogState=${diag.catalogState}, voices=${JSON.stringify(diag.voices)})`,
    );
  }
}
