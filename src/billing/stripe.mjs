/**
 * Billing: Stripe Checkout for the $1/month Party plan, no SDK.
 *
 * The webhook handler is idempotent by `stripe_event_id`, verifies the signature
 * before touching the database, and enforces a timestamp tolerance so a captured
 * delivery cannot be replayed forever.
 */
import { one, run } from '../db.mjs';
import { HttpError } from '../errors.mjs';
import { hmacHex, safeEqual } from '../crypto.mjs';

const STRIPE_API = 'https://api.stripe.com/v1';

const formEncode = (value, prefix = '', out = new URLSearchParams()) => {
  if (value == null) return out;
  if (Array.isArray(value)) {
    value.forEach((item, index) => formEncode(item, `${prefix}[${index}]`, out));
    return out;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      formEncode(item, prefix ? `${prefix}[${key}]` : key, out);
    }
    return out;
  }
  out.append(prefix, String(value));
  return out;
};

async function stripeRequest(config, path, { method = 'POST', body, fetchImpl = fetch } = {}) {
  if (!config.stripe.secretKey) {
    throw new HttpError(503, 'billing_not_configured', 'Billing is not configured on this instance.');
  }
  const response = await fetchImpl(`${STRIPE_API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.stripe.secretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: body ? formEncode(body).toString() : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) {
    const message = payload?.error?.message || `Stripe returned ${response.status}`;
    throw new HttpError(503, 'stripe_error', message, { status: response.status });
  }
  return payload;
}

/**
 * Verify a `Stripe-Signature` header: `t=<unix>,v1=<hex>[,v1=<hex>]`.
 * Returns {ok, reason}; never throws on a malformed header.
 */
export function verifyStripeSignature({ payload, header, secret, toleranceSec = 300, now = Date.now() }) {
  if (!secret) return { ok: false, reason: 'no_secret' };
  if (!header) return { ok: false, reason: 'missing_header' };

  const parts = String(header)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index);
    const value = part.slice(index + 1);
    if (key === 't') timestamp = Number(value);
    if (key === 'v1') signatures.push(value);
  }

  if (!Number.isFinite(timestamp) || signatures.length === 0) return { ok: false, reason: 'malformed_header' };
  if (Math.abs(now / 1000 - timestamp) > toleranceSec) return { ok: false, reason: 'timestamp_outside_tolerance' };

  const expected = hmacHex(secret, `${timestamp}.${payload}`);
  const matched = signatures.some((signature) => safeEqual(signature, expected));
  return matched ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

export async function createCheckoutSession({ config, user, fetchImpl = fetch }) {
  if (!config.stripe.priceId) {
    throw new HttpError(503, 'billing_not_configured', 'No Stripe price is configured for the Party plan.');
  }
  const session = await stripeRequest(config, '/checkout/sessions', {
    body: {
      mode: 'subscription',
      line_items: [{ price: config.stripe.priceId, quantity: 1 }],
      success_url: `${config.publicUrl}/?billing=success`,
      cancel_url: `${config.publicUrl}/?billing=cancelled`,
      client_reference_id: user.id,
      customer_email: user.email,
      allow_promotion_codes: 'false',
      subscription_data: {
        metadata: { user_id: user.id, plan: 'party' },
      },
      metadata: { user_id: user.id, plan: 'party' },
    },
    fetchImpl,
  });
  return { url: session.url, id: session.id };
}

export async function createPortalSession({ config, user, fetchImpl = fetch }) {
  const customerId = user.stripe_customer_id;
  if (!customerId) throw new HttpError(409, 'no_customer', 'There is no billing account to manage yet.');
  const session = await stripeRequest(config, '/billing_portal/sessions', {
    body: { customer: customerId, return_url: `${config.publicUrl}/` },
    fetchImpl,
  });
  return { url: session.url };
}

export async function fetchSubscription({ config, subscriptionId, fetchImpl = fetch }) {
  if (!subscriptionId) return null;
  return stripeRequest(config, `/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: 'GET', fetchImpl });
}

function applySubscriptionRow(db, { userId, subscription, customerId, now }) {
  const periodEnd = subscription?.current_period_end
    ? new Date(Number(subscription.current_period_end) * 1000).toISOString()
    : null;
  run(
    db,
    `UPDATE users SET
       plan = 'party',
       plan_status = ?,
       plan_period_end = COALESCE(?, plan_period_end),
       cancel_at_period_end = ?,
       stripe_customer_id = COALESCE(?, stripe_customer_id),
       stripe_subscription_id = COALESCE(?, stripe_subscription_id),
       updated_at = ?
     WHERE id = ?`,
    subscription?.status || 'active',
    periodEnd,
    subscription?.cancel_at_period_end ? 1 : 0,
    customerId || null,
    subscription?.id || null,
    new Date(now).toISOString(),
    userId,
  );
}

export function findUserByCustomer(db, customerId) {
  if (!customerId) return null;
  return one(db, 'SELECT * FROM users WHERE stripe_customer_id = ?', customerId);
}

/**
 * Records the event (unique on stripe_event_id) then applies it. Returns
 * {handled, duplicate} so the caller can answer 200 either way.
 */
export async function handleStripeEvent({ db, config, event, fetchImpl = fetch, now = Date.now() }) {
  const eventId = event?.id || null;
  const type = event?.type || 'unknown';

  if (eventId) {
    const inserted = run(
      db,
      `INSERT OR IGNORE INTO billing_events (stripe_event_id, type, payload, created_at) VALUES (?, ?, ?, ?)`,
      eventId,
      type,
      JSON.stringify(event).slice(0, 20000),
      new Date(now).toISOString(),
    );
    if (Number(inserted.changes || 0) === 0) return { handled: false, duplicate: true, type };
  }

  const object = event?.data?.object || {};
  let userId = object?.metadata?.user_id || object?.client_reference_id || null;

  if (!userId && object?.customer) {
    const user = findUserByCustomer(db, object.customer);
    userId = user?.id || null;
  }
  if (!userId && object?.subscription) {
    const user = one(db, 'SELECT * FROM users WHERE stripe_subscription_id = ?', object.subscription);
    userId = user?.id || null;
  }

  switch (type) {
    case 'checkout.session.completed': {
      if (!userId) break;
      run(
        db,
        `UPDATE users SET plan = 'party', plan_status = 'active',
           stripe_customer_id = ?, stripe_subscription_id = ?, updated_at = ?
         WHERE id = ?`,
        object.customer || null,
        object.subscription || null,
        new Date(now).toISOString(),
        userId,
      );
      if (object.subscription) {
        const subscription = await fetchSubscription({ config, subscriptionId: object.subscription, fetchImpl }).catch(() => null);
        if (subscription) applySubscriptionRow(db, { userId, subscription, customerId: object.customer, now });
      }
      run(db, 'UPDATE billing_events SET user_id = ? WHERE stripe_event_id = ?', userId, eventId);
      break;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      if (!userId) break;
      const status = type.endsWith('deleted') ? 'canceled' : object.status || 'active';
      applySubscriptionRow(db, {
        userId,
        subscription: { ...object, status },
        customerId: object.customer,
        now,
      });
      run(db, 'UPDATE billing_events SET user_id = ? WHERE stripe_event_id = ?', userId, eventId);
      break;
    }
    case 'invoice.paid': {
      if (!userId) break;
      run(db, 'UPDATE users SET plan_status = ?, updated_at = ? WHERE id = ?', 'active', new Date(now).toISOString(), userId);
      break;
    }
    case 'invoice.payment_failed': {
      if (!userId) break;
      run(db, 'UPDATE users SET plan_status = ?, updated_at = ? WHERE id = ?', 'past_due', new Date(now).toISOString(), userId);
      break;
    }
    default:
      break;
  }

  return { handled: true, duplicate: false, type, userId };
}

/**
 * Party entitlement. A 3-day grace window means a failed renewal does not lock a
 * DJ out mid-set at 1am, while still being strict a week later.
 */
export function partyEntitlement(user, now = Date.now(), graceDays = 3) {
  if (!user) return { allowed: false, reason: 'signed_out' };
  if (user.plan !== 'party') return { allowed: false, reason: 'no_plan' };
  const status = user.plan_status;
  if (!['active', 'trialing', 'past_due'].includes(status)) {
    return { allowed: false, reason: `status_${status}` };
  }
  const periodEnd = user.plan_period_end ? Date.parse(user.plan_period_end) : null;
  if (periodEnd != null) {
    const graceMs = graceDays * 864e5;
    if (now > periodEnd + graceMs) {
      return { allowed: false, reason: 'expired', periodEnd };
    }
  }
  return { allowed: true, reason: 'active', periodEnd };
}

/** Stripe's fee on $1.00 (2.9% + $0.30) is 32.9%. Surface that to the operator. */
export function feeBreakdown(amountCents, { percent = 2.9, fixedCents = 30 } = {}) {
  const fee = Math.round(amountCents * (percent / 100) + fixedCents);
  const net = amountCents - fee;
  return {
    gross: amountCents,
    fee,
    net,
    effectivePercent: amountCents === 0 ? 0 : Math.round((fee / amountCents) * 1000) / 10,
  };
}
