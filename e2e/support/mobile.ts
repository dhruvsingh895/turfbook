import { expect, type Page } from '@playwright/test';

export async function waitForIdle(page: Page): Promise<void> {
  await page.waitForFunction(() => !document.querySelector('.loading-state'));
}

/**
 * Mobile 390x844 layout checks: no horizontal page overflow, 44px touch
 * targets, 16px form text, and the header nav fitting inside the viewport.
 */
export async function expectMobileLayout(page: Page, label: string): Promise<void> {
  await waitForIdle(page).catch(() => undefined);
  const metrics = await page.evaluate(() => {
    // On mobile emulation `window.innerWidth` can grow with overflowing
    // content, so measure against the layout viewport width instead.
    const innerWidth = document.documentElement.clientWidth;
    const docScrollWidth = document.documentElement.scrollWidth;
    const bodyScrollWidth = document.body.scrollWidth;
    const visible = (el: HTMLElement) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const smallTargets: string[] = [];
    const selector =
      'button, .btn, [role="tab"], .nav-link, input:not([type="hidden"]):not([type="checkbox"]), select, textarea, .checkbox-pill';
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      if (!visible(el) || el.closest('.sr-only')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height < 43.5) {
        const name = (el.getAttribute('aria-label') || el.textContent || el.id || el.className)
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 40);
        smallTargets.push(`${el.tagName.toLowerCase()} h=${rect.height.toFixed(1)} "${name}"`);
      }
    }
    const smallFonts: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      'input:not([type="hidden"]):not([type="checkbox"]), select, textarea',
    )) {
      if (!visible(el)) continue;
      const px = parseFloat(getComputedStyle(el).fontSize);
      if (px < 15.9) smallFonts.push(`${el.tagName.toLowerCase()}#${el.id || ''} ${px}px`);
    }
    const nav = document.querySelector<HTMLElement>('.main-nav');
    const navLinks = nav ? [...nav.querySelectorAll<HTMLElement>('a')] : [];
    const navData = nav
      ? {
          right: Math.round(nav.getBoundingClientRect().right),
          scrollWidth: nav.scrollWidth,
          clientWidth: nav.clientWidth,
          linksInViewport: navLinks.every((link) => {
            const rect = link.getBoundingClientRect();
            return rect.left >= -1 && rect.right <= innerWidth + 1 && rect.height >= 43.5;
          }),
        }
      : null;
    return {
      innerWidth,
      docScrollWidth,
      bodyScrollWidth,
      smallTargets,
      smallFonts,
      navData,
      navLinkCount: navLinks.length,
    };
  });

  expect(metrics.docScrollWidth, `${label}: document horizontal overflow`).toBeLessThanOrEqual(
    metrics.innerWidth + 1,
  );
  expect(metrics.bodyScrollWidth, `${label}: body horizontal overflow`).toBeLessThanOrEqual(
    metrics.innerWidth + 1,
  );
  expect(metrics.smallTargets, `${label}: touch targets below 44px`).toEqual([]);
  expect(metrics.smallFonts, `${label}: input font size below 16px`).toEqual([]);
  if (metrics.navData) {
    expect(metrics.navData.right, `${label}: nav clips viewport`).toBeLessThanOrEqual(
      metrics.innerWidth + 1,
    );
    expect(metrics.navData.scrollWidth, `${label}: nav overflows`).toBeLessThanOrEqual(
      metrics.navData.clientWidth + 1,
    );
    expect(metrics.navData.linksInViewport, `${label}: nav links out of viewport`).toBe(true);
  }
}
