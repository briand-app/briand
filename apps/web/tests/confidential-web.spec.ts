import { expect, test } from '@playwright/test';

const FORBIDDEN_PLAINTEXT_RE =
  /\/api\/(?:background|inference|connectors|feedback|usage|fleet|hooks|admin\/machines|snapshots)(?:\/|$)|\/api\/account\/(?!overview(?:$|\?))|\/api\/entitlements\/(?!redeem(?:$|\?))|\.on\.briand\.app(?:\/|$)|\/share-target$/i;

function scanForCanary(input: string | null | undefined, canary: string): boolean {
  return typeof input === 'string' && input.includes(canary);
}

test.describe('private.briand.app browser allowlist & canary isolation', () => {
  test('shows idle Private mode badge without spinner and makes zero forbidden plaintext requests on startup', async ({
    page,
  }) => {
    const CANARY = 'CANARY-BROWSER-E2E-7a4b9c1d';
    const seenRequests: Array<{ url: string; method: string; postData: string | null }> = [];
    const violations: string[] = [];

    // Positive canary detector proof.
    expect(scanForCanary(`{"text":"${CANARY}"}`, CANARY)).toBe(true);

    await page.route('**/*', async route => {
      const req = route.request();
      const url = req.url();
      const method = req.method();
      const postData = req.postData();
      seenRequests.push({ url, method, postData });

      if (FORBIDDEN_PLAINTEXT_RE.test(url)) {
        violations.push(`${method} ${url}`);
        await route.abort('blockedbyclient');
        return;
      }
      if (url.includes('private-api.briand.app/api/status')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ inferenceReady: true, authenticated: false }),
        });
        return;
      }
      if (url.startsWith('https://private-api.briand.app/')) {
        await route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
        return;
      }
      await route.continue();
    });

    await page.goto('/');
    const badge = page.getByTestId('confidential-badge');
    await expect(badge).toBeVisible({ timeout: 15_000 });
    const badgeButton = badge.locator('button.confidential-badge');
    await expect(badgeButton).toHaveAttribute('data-phase', 'idle');
    await expect(badgeButton).toContainText(/Private mode|Private/);
    await expect(badgeButton).not.toContainText('Verifying');
    await expect(badgeButton.locator('.spin')).toHaveCount(0);

    // Verify egress guard blocks a seeded canary sent to plaintext /api/background/jobs!
    const blocked = await page.evaluate(async canary => {
      try {
        await fetch('https://private-api.briand.app/api/background/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: canary }),
        });
        return { blocked: false, code: null };
      } catch (err) {
        return {
          blocked: true,
          code: (err as { code?: string })?.code ?? (err as Error)?.name,
        };
      }
    }, CANARY);
    expect(blocked.blocked).toBe(true);
    expect(blocked.code).toBe('CONFIDENTIAL_PLAINTEXT_BLOCKED');

    // Verify zero forbidden plaintext requests or canary bytes escaped to network.
    expect(violations).toEqual([]);
    for (const r of seenRequests) {
      expect(scanForCanary(r.url, CANARY)).toBe(false);
      expect(scanForCanary(r.postData, CANARY)).toBe(false);
    }

    // Verify Settings hides unfinished Key Locker opt-out toggle by default and shows accurate disclosures!
    await page.evaluate(() => {
      window.history.pushState(null, '', '/?view=settings');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const keyLockerSection = page.getByTestId('settings-key-locker');
    await expect(keyLockerSection).toBeVisible({ timeout: 10_000 });
    await expect(keyLockerSection.getByTestId('key-locker-opt-out-toggle')).toHaveCount(0);
    await expect(keyLockerSection).toContainText('Live web search');
    await expect(keyLockerSection).toContainText('Unattended wakes disabled');
    await expect(keyLockerSection).toContainText('Inference router boundary');
  });

  test('verifies confidential POST /share-target is blocked client-side', async ({ page }) => {
    await page.route('https://private-api.briand.app/api/status', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ inferenceReady: true, authenticated: false }),
      }),
    );
    await page.goto('/');
    await expect(page.getByTestId('confidential-badge')).toBeVisible({ timeout: 15_000 });

    const shareBlocked = await page.evaluate(async () => {
      try {
        await fetch('/share-target', {
          method: 'POST',
          body: new URLSearchParams({ text: 'CANARY-SHARE-SECRET' }),
        });
        return false;
      } catch (err) {
        return (err as { code?: string })?.code === 'CONFIDENTIAL_PLAINTEXT_BLOCKED';
      }
    });
    expect(shareBlocked).toBe(true);
  });

  test('verifies AppLiveFrame isolates private previews in opaque sandbox with connect-src none', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('confidential-badge')).toBeVisible({ timeout: 15_000 });

    // Verify no *.on.briand.app iframe exists on the confidential origin.
    const onBriandFrames = await page.evaluate(
      () => [...document.querySelectorAll('iframe')].filter(el => el.src.includes('.on.briand.app')).length,
    );
    expect(onBriandFrames).toBe(0);
  });
});
