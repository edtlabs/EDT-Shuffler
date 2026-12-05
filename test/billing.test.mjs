import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyStripeSignature, partyEntitlement, feeBreakdown } from '../src/billing/stripe.mjs';
import { hmacHex } from '../src/crypto.mjs';

const SECRET = 'whsec_test_secret';
const PAYLOAD = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
const T = 1_790_000_000;

test('a correctly signed Stripe webhook verifies', () => {
  const signature = hmacHex(SECRET, `${T}.${PAYLOAD}`);
  const result = verifyStripeSignature({
    payload: PAYLOAD,
    header: `t=${T},v1=${signature}`,
    secret: SECRET,
    now: T * 1000,
  });
  assert.equal(result.ok, true);
});

test('a tampered body, a stale timestamp and a missing secret all fail', () => {
  const signature = hmacHex(SECRET, `${T}.${PAYLOAD}`);
  assert.equal(
    verifyStripeSignature({ payload: `${PAYLOAD} `, header: `t=${T},v1=${signature}`, secret: SECRET, now: T * 1000 }).ok,
    false,
  );
  assert.equal(
    verifyStripeSignature({
      payload: PAYLOAD,
      header: `t=${T},v1=${signature}`,
      secret: SECRET,
      now: (T + 600) * 1000,
    }).reason,
    'timestamp_outside_tolerance',
  );
  assert.equal(verifyStripeSignature({ payload: PAYLOAD, header: `t=${T},v1=${signature}`, secret: '' }).reason, 'no_secret');
  assert.equal(verifyStripeSignature({ payload: PAYLOAD, header: null, secret: SECRET }).reason, 'missing_header');
  assert.equal(verifyStripeSignature({ payload: PAYLOAD, header: `t=${T}`, secret: SECRET }).reason, 'malformed_header');
});

test('multiple v1 signatures are accepted if one matches (Stripe rotates secrets)', () => {
  const good = hmacHex(SECRET, `${T}.${PAYLOAD}`);
  const result = verifyStripeSignature({
    payload: PAYLOAD,
    header: `t=${T},v1=deadbeef,v1=${good}`,
    secret: SECRET,
    now: T * 1000,
  });
  assert.equal(result.ok, true);
});

const user = (over = {}) => ({
  plan: 'party',
  plan_status: 'active',
  plan_period_end: new Date(Date.now() + 10 * 864e5).toISOString(),
  ...over,
});

test('party entitlement respects plan, status, period and grace', () => {
  const now = Date.now();
  assert.equal(partyEntitlement(user(), now).allowed, true);
  assert.equal(partyEntitlement(user({ plan: 'free' }), now).reason, 'no_plan');
  assert.equal(partyEntitlement(user({ plan_status: 'canceled' }), now).reason, 'status_canceled');
  assert.equal(partyEntitlement(null, now).reason, 'signed_out');

  const lapsed = user({ plan_period_end: new Date(now - 1 * 864e5).toISOString() });
  assert.equal(partyEntitlement(lapsed, now, 3).allowed, true, 'one day late is still inside the 3-day grace');

  const longLapsed = user({ plan_period_end: new Date(now - 5 * 864e5).toISOString() });
  assert.equal(partyEntitlement(longLapsed, now, 3).reason, 'expired');

  const pastDue = user({ plan_status: 'past_due', plan_period_end: new Date(now + 864e5).toISOString() });
  assert.equal(partyEntitlement(pastDue, now).allowed, true, 'a failed renewal must not cut a set off');
});

test('the $1 price is 33% eaten by card fees and that is reported', () => {
  const breakdown = feeBreakdown(100);
  assert.equal(breakdown.gross, 100);
  assert.equal(breakdown.fee, 33);
  assert.equal(breakdown.net, 67);
  assert.equal(breakdown.effectivePercent, 33);
  assert.equal(feeBreakdown(0).effectivePercent, 0);
});
