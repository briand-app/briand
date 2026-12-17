import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EntitlementError, EntitlementLedger } from './entitlement-ledger.js';
import type { VerifiedBriandToken } from './blind-token-verifier.js';

function tok(unit: VerifiedBriandToken['unit'], nullifier: string): VerifiedBriandToken {
  return {
    kid: `briand:${unit}:2026-Q4`,
    unit,
    epoch: '2026-Q4',
    nullifier,
    redeemBefore: new Date(Date.now() + 86_400_000).toISOString(),
  };
}

describe('EntitlementLedger', () => {
  it('redeems vm seats and llm credits, prevents double-spend atomically, and enforces toggles', () => {
    let nowMs = Date.parse('2026-11-23T12:00:00Z');
    const ledger = new EntitlementLedger({
      path: ':memory:',
      defaultEnforced: false,
      now: () => nowMs,
    });

    try {
      const did = 'did:dht:alice123';
      assert.equal(ledger.isEnforcementEnabled(), false);

      // Sandbox mode: allowed even with 0 grants
      ledger.assertVmSeatAllowed(did);
      ledger.assertLlmAllowed(did, 500_000);

      // Flip enforcement on
      ledger.setEnforcementEnabled(true);
      assert.equal(ledger.isEnforcementEnabled(), true);

      assert.throws(
        () => ledger.assertVmSeatAllowed(did),
        (err: unknown) => err instanceof EntitlementError && err.status === 402 && err.code === 'VM_SEAT_REQUIRED',
      );
      assert.throws(
        () => ledger.assertLlmAllowed(did, 0),
        (err: unknown) => err instanceof EntitlementError && err.status === 402 && err.code === 'LLM_CREDITS_REQUIRED',
      );

      // Redeem vm-seat-30d + llm-usd1 + llm-usd5
      const firstBatch = [
        tok('vm-seat-30d', 'n-seat-1'),
        tok('llm-usd1', 'n-llm-1'),
        tok('llm-usd5', 'n-llm-5'),
      ];
      const r1 = ledger.redeemVerifiedTokens(did, firstBatch);
      assert.equal(r1.addedVmDays, 30);
      assert.equal(r1.addedLlmMicros, 6_000_000);
      const expectedSeatEnd = new Date(nowMs + 30 * 86_400_000);
      expectedSeatEnd.setUTCHours(23, 59, 59, 0);
      assert.equal(r1.vmSeatExpiresAt, expectedSeatEnd.toISOString());

      // Exact same owner retrying the exact same batch (e.g. lost HTTP reply) is idempotent without double-crediting
      const r1Replay = ledger.redeemVerifiedTokens(did, firstBatch);
      assert.deepEqual(r1Replay, r1);
      assert.equal(ledger.getAccountStatus(did, 0).llmGrantedMicros, 6_000_000);

      // Even after 16+ minutes (past the old 15m TTL), same-owner retry of the exact batch still confirms idempotently
      nowMs += 17 * 60_000;
      const r1LateReplay = ledger.redeemVerifiedTokens(did, firstBatch);
      assert.deepEqual(r1LateReplay, r1);
      assert.equal(ledger.getAccountStatus(did, 0).llmGrantedMicros, 6_000_000);

      // Different owner presenting the exact same batch still gets rejected with 409 TOKEN_ALREADY_SPENT
      assert.throws(
        () => ledger.redeemVerifiedTokens('did:dht:other999', firstBatch),
        (err: unknown) => err instanceof EntitlementError && err.status === 409 && err.code === 'TOKEN_ALREADY_SPENT',
      );

      ledger.assertVmSeatAllowed(did);
      ledger.assertLlmAllowed(did, 5_999_999);
      assert.throws(
        () => ledger.assertLlmAllowed(did, 6_000_000),
        (err: unknown) => err instanceof EntitlementError && err.status === 402,
      );

      // Atomic rollback: fresh token + spent token fails with 409 and credits neither
      assert.throws(
        () => ledger.redeemVerifiedTokens('did:dht:bob456', [tok('llm-usd5', 'n-fresh'), tok('llm-usd1', 'n-llm-1')]),
        (err: unknown) => err instanceof EntitlementError && err.status === 409 && err.code === 'TOKEN_ALREADY_SPENT',
      );
      assert.equal(ledger.getAccountStatus('did:dht:bob456', 0).llmGrantedMicros, 0);

      // Fresh token rejected in failed batch wasn't burned
      const bobRedeem = ledger.redeemVerifiedTokens('did:dht:bob456', [tok('llm-usd5', 'n-fresh')]);
      assert.equal(bobRedeem.addedLlmMicros, 5_000_000);

      // Admin adjust + suspend
      ledger.adminAdjustAccount(did, { vmSeatDays: 15, llmUsdCents: 250, suspended: true, notes: 'VIP pause' });
      const status = ledger.getAccountStatus(did, 1_000_000, true);
      assert.equal(status.suspended, true);
      assert.equal(status.llmGrantedMicros, 8_500_000);
      assert.equal(status.llmRemainingMicros, 7_500_000);
      assert.equal(status.notes, 'VIP pause');
      assert.ok((status.grants?.length ?? 0) >= 3);

      assert.throws(
        () => ledger.assertVmSeatAllowed(did),
        (err: unknown) => err instanceof EntitlementError && err.status === 403 && err.code === 'ACCOUNT_SUSPENDED',
      );
      assert.throws(
        () => ledger.assertLlmAllowed(did, 0),
        (err: unknown) => err instanceof EntitlementError && err.status === 403 && err.code === 'ACCOUNT_SUSPENDED',
      );

      // System scopes always bypass
      ledger.assertVmSeatAllowed('system:unscoped');
      ledger.assertLlmAllowed('system:unscoped', 999_999_999);
    } finally {
      ledger.close();
    }
  });
});
