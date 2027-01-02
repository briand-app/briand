import { describe, expect, it } from 'bun:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  METERING_ERROR_CODES,
  type AccountOverviewResponse,
  type MeteringErrorCode,
} from '@briand/shared/account-overview';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { ApiError } from '../src/api';
import { errorText, isEntitlementErrorCode } from '../src/error-text';
import { PlanAndUsageSection } from '../src/settings/PlanAndUsageSection';
import {
  computeNextTimerDelayMs,
  estimateDelegatedDwnStorage,
  formatResetCountdown,
  formatStorageUsage,
  MAX_TIMER_DELAY_MS,
  nextResetDeadlineMs,
  ONE_GIB_BYTES,
  type AccountUsageController,
} from '../src/shell/useAccountUsage';
import { bucketStatusLabel, bucketTone, UsagePopover } from '../src/shell/UsagePopover';
import { UsageWidget } from '../src/shell/UsageWidget';
import { getStarterHandoffToken, setStarterHandoffToken } from '../src/wallet-approval';

const { createElement } = React;

function makeOverview(overrides?: Partial<AccountOverviewResponse>): AccountOverviewResponse {
  const resetsAt = '2027-01-09T00:00:00.000Z';
  return {
    accountId: 'ac_0123456789abcdef',
    suspended: false,
    plan: {
      active: true,
      vmSeatActive: true,
      weekNumber: 3,
      totalWeeks: 13,
      aiExpiresAt: '2027-04-01T00:00:00.000Z',
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      weekResetsAt: resetsAt,
    },
    usage: {
      privateAi: { percent: 42, inBuffer: false, exhausted: false, resetsAt },
      imageGen: { percent: 15, inBuffer: false, exhausted: false, resetsAt },
      videoGen: { percent: 0, inBuffer: false, exhausted: false, resetsAt },
    },
    ...overrides,
  };
}

describe('useAccountUsage helpers & delegated DWN storage', () => {
  it('returns null reset deadline when !plan.active and clamps 32-bit timer delays safely', () => {
    const active = makeOverview();
    expect(nextResetDeadlineMs(active)).toBe(Date.parse('2027-01-09T00:00:00.000Z'));

    const expired = makeOverview({
      plan: { ...active.plan, active: false, weekResetsAt: '2027-01-09T00:00:00.000Z' },
    });
    expect(nextResetDeadlineMs(expired)).toBeNull();
    expect(nextResetDeadlineMs(null)).toBeNull();

    const now = Date.parse('2027-01-02T00:00:00.000Z');
    const farFuture = now + 45 * 86_400_000; // > 24.8 days
    expect(computeNextTimerDelayMs(farFuture, now)).toBe(MAX_TIMER_DELAY_MS);
    expect(computeNextTimerDelayMs(now - 5_000, now)).toBe(1_000);
    expect(formatResetCountdown('2027-01-04T06:00:00.000Z', now)).toBe('Resets in 2d 6h');
    expect(formatResetCountdown('2027-01-02T00:00:30.000Z', now)).toBe('Resets in <1m');
  });

  it('estimates DWN storage strictly per-module with local revocation check, skips 401/403 optional modules, and falls back to Unavailable', async () => {
    const seenFilters: Array<Record<string, unknown>> = [];
    const seenRemoteFlags: boolean[] = [];
    const coreUri = 'https://briand.app/modules/briand-private/v1';

    const makeMockApi = (opts: {
      filesStatus?: number;
      coreStatus?: number;
      filesGranted?: boolean;
      throwOnCore?: boolean;
    }) =>
      ({
        connectedDid: 'did:dht:owner',
        delegateDid: 'did:jwk:delegate',
        agent: {
          permissions: {
            getPermissionForRequest: async ({ module }: { module: string }) => {
              if (module === FILES_PROTOCOL_URI && opts.filesGranted === false) {
                throw Object.assign(new Error('not found'), { name: 'PermissionGrantNotFoundError' });
              }
              return { grant: { id: `grant-${module}` } };
            },
            isGrantRevoked: async ({ remote }: { remote: boolean }) => {
              seenRemoteFlags.push(remote);
              return false;
            },
          },
        },
        dwn: {
          records: {
            query: async ({
              filter,
              pagination,
            }: {
              filter: Record<string, unknown>;
              pagination?: { cursor?: string };
            }) => {
              seenFilters.push(filter);
              expect(typeof filter.module).toBe('string');
              if (filter.module === coreUri) {
                if (opts.throwOnCore) throw new Error('DWN unreachable');
                if (opts.coreStatus && opts.coreStatus !== 200)
                  return { status: { code: opts.coreStatus }, records: [] };
                if (!pagination?.cursor) {
                  return {
                    status: { code: 200 },
                    records: [{ dataSize: 10 * 1024 * 1024 }, { dataSize: 5 * 1024 * 1024 }],
                    cursor: 'page-2',
                  };
                }
                return { status: { code: 200 }, records: [{ dataSize: 2 * 1024 * 1024 }] };
              }
              if (filter.module === FILES_PROTOCOL_URI) {
                if (opts.filesStatus && opts.filesStatus !== 200) {
                  return { status: { code: opts.filesStatus }, records: [] };
                }
                return { status: { code: 200 }, records: [{ dataSize: 8 * 1024 * 1024 }] };
              }
              return { status: { code: 200 }, records: [] };
            },
          },
        },
      }) as any;

    // Full Briand + Files measurement across paginated records
    const res = await estimateDelegatedDwnStorage(makeMockApi({}), [
      { uri: coreUri, optional: false },
      { uri: FILES_PROTOCOL_URI, optional: true },
    ]);
    expect(res.status).toBe('ready');
    expect(res.usedBytes).toBe(25 * 1024 * 1024);
    expect(res.recordCount).toBe(4);
    expect(formatStorageUsage(res)).toBe('25 MB / 1 GB');
    expect(seenRemoteFlags.every(flag => flag === false)).toBe(true);
    expect(seenFilters.every(filter => Boolean(filter.module))).toBe(true);

    // 403 on optional Files module is skipped without failing Briand total
    const skip403 = await estimateDelegatedDwnStorage(makeMockApi({ filesStatus: 403 }), [
      { uri: coreUri, optional: false },
      { uri: FILES_PROTOCOL_URI, optional: true },
    ]);
    expect(skip403.status).toBe('ready');
    expect(skip403.usedBytes).toBe(17 * 1024 * 1024);

    // Error on required Briand module -> Unavailable
    const unavailable = await estimateDelegatedDwnStorage(makeMockApi({ throwOnCore: true }), [
      { uri: coreUri, optional: false },
      { uri: FILES_PROTOCOL_URI, optional: true },
    ]);
    expect(unavailable.status).toBe('unavailable');
    expect(formatStorageUsage(unavailable)).toBe('Unavailable');

    // Fractional GB display
    expect(
      formatStorageUsage({ status: 'ready', usedBytes: ONE_GIB_BYTES / 2, limitBytes: ONE_GIB_BYTES, recordCount: 1 }),
    ).toBe('0.50 GB / 1 GB');
  });
});

describe('zero-dollar error-text and Usage UI rendering', () => {
  it('renders zero-dollar messages for every MeteringErrorCode', () => {
    for (const raw of METERING_ERROR_CODES) {
      const code = raw as MeteringErrorCode;
      const text = errorText(new ApiError('raw', 402, [], code, 'private_ai', '2099-01-09T00:00:00.000Z'));
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/\$|\busd\b|\bcents?\b|credit/i);
    }
    expect(isEntitlementErrorCode('WEEKLY_LIMIT_REACHED')).toBe(true);
    expect(isEntitlementErrorCode('AI_PLAN_EXPIRED')).toBe(true);
    expect(isEntitlementErrorCode('METERING_UNAVAILABLE')).toBe(false);
  });

  it('renders UsageWidget, UsagePopover, and PlanAndUsageSection with zero dollars or credits across all states', () => {
    const active = makeOverview({
      usage: {
        privateAi: { percent: 94, inBuffer: false, exhausted: false, resetsAt: '2027-01-09T00:00:00.000Z' },
        imageGen: { percent: 100, inBuffer: true, exhausted: true, resetsAt: '2027-01-09T00:00:00.000Z' },
        videoGen: { percent: 100, inBuffer: false, exhausted: true, resetsAt: '2027-01-09T00:00:00.000Z' },
      },
    });
    // Live private-api emits { percent: 100, inBuffer: true, exhausted: true } while inside completion buffer.
    expect(bucketTone(active.usage.imageGen)).toBe('is-warn');
    expect(bucketStatusLabel(active.usage.imageGen)).toBe('Completion buffer');
    expect(bucketTone(active.usage.videoGen)).toBe('is-full');
    expect(bucketStatusLabel(active.usage.videoGen)).toBe('Limit reached');

    // Starter handoff token setter/getter used across QR retry.
    setStarterHandoffToken('hoff_retry_check');
    expect(getStarterHandoffToken()).toBe('hoff_retry_check');
    setStarterHandoffToken(undefined);
    expect(getStarterHandoffToken()).toBeUndefined();
    const storageReady = {
      status: 'ready' as const,
      usedBytes: 24 * 1024 * 1024,
      limitBytes: ONE_GIB_BYTES,
      recordCount: 8,
    };
    const storageUnavailable = {
      status: 'unavailable' as const,
      usedBytes: null,
      limitBytes: ONE_GIB_BYTES,
      recordCount: 0,
    };

    const widgetHtml = renderToStaticMarkup(
      createElement(UsageWidget, { overview: active, storage: storageReady, onOpenSettings: () => {} }),
    );
    expect(widgetHtml).toContain('Week 3 of 13');
    expect(widgetHtml).toContain('Private AI');
    expect(widgetHtml).toContain('94%');
    expect(widgetHtml).toContain('Near limit');
    expect(widgetHtml).toContain('24 MB / 1 GB');
    expect(widgetHtml).not.toMatch(/\$|\busd\b|\bcents?\b|credit/i);

    const popoverHtml = renderToStaticMarkup(
      createElement(UsagePopover, {
        overview: active,
        storage: storageUnavailable,
        onClose: () => {},
        onOpenSettings: () => {},
      }),
    );
    expect(popoverHtml).toContain('Completion buffer');
    expect(popoverHtml).toContain('Limit reached');
    expect(popoverHtml).toContain('Unavailable');
    expect(popoverHtml).toContain('https://wallet.enbox.id/storage');
    expect(popoverHtml).not.toMatch(/\$|\busd\b|\bcents?\b|credit/i);

    const expired = makeOverview({
      plan: { ...active.plan, active: false, weekResetsAt: null },
      usage: active.usage,
    });
    const usageCtrl: AccountUsageController = {
      overview: expired,
      loading: false,
      error: '',
      storage: storageReady,
      applyOverview: () => {},
      refresh: async () => {},
      refreshStorage: async () => {},
    };
    const settingsHtml = renderToStaticMarkup(
      createElement(PlanAndUsageSection, { ownerDid: 'did:dht:owner', usage: usageCtrl }),
    );
    expect(settingsHtml).toContain('Plan &amp; Usage');
    expect(settingsHtml).toContain('AI plan ended');
    expect(settingsHtml).toContain('In completion buffer for active work');
    expect(settingsHtml).toContain('ac_0123456789abcdef');
    expect(settingsHtml).toContain('Copy Support ID');
    expect(settingsHtml).toContain('Renew / Enter invite code');
    expect(settingsHtml).not.toMatch(/\$|\busd\b|\bcents?\b|credit/i);
  });
});
