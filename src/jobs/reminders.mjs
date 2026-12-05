/**
 * The only scheduled work in the product: one expiry reminder per paid period.
 *
 * Idempotency lives in the database (`email_log` unique on user+kind+period), not
 * in the scheduler, so running this twice — a restart, a manual run, a double
 * timer — still sends one email.
 */
import { all, one, run } from '../db.mjs';
import { expiryEmail } from '../mailer.mjs';

export async function expireLapsedSubscriptions(db, { now = Date.now(), graceDays = 3 } = {}) {
  const cutoff = new Date(now - graceDays * 864e5).toISOString();
  const result = run(
    db,
    `UPDATE users SET plan_status = 'expired', updated_at = ?
      WHERE plan = 'party'
        AND plan_status IN ('active', 'trialing', 'past_due')
        AND plan_period_end IS NOT NULL
        AND plan_period_end < ?`,
    new Date(now).toISOString(),
    cutoff,
  );
  return Number(result.changes || 0);
}

export async function runReminderSweep({ db, config, mailer, now = Date.now(), logger = console }) {
  const leadDays = Number(config.reminderLeadDays || 3);
  const leadCutoff = new Date(now + leadDays * 864e5).toISOString();
  // Do not email about a period that already ended hours ago; that's noise.
  const floor = new Date(now - 3600_000).toISOString();

  const candidates = all(
    db,
    `SELECT id, email, name, plan_period_end
       FROM users
      WHERE plan = 'party'
        AND plan_status IN ('active', 'trialing', 'past_due')
        AND plan_period_end IS NOT NULL
        AND plan_period_end <= ?
        AND plan_period_end >= ?`,
    leadCutoff,
    floor,
  );

  const summary = { candidates: candidates.length, sent: 0, skipped: 0, failed: 0 };

  for (const user of candidates) {
    const periodKey = String(user.plan_period_end).slice(0, 10);
    const existing = one(
      db,
      `SELECT * FROM email_log WHERE user_id = ? AND kind = 'expiry' AND period_key = ?`,
      user.id,
      periodKey,
    );
    if (existing?.sent_at) {
      summary.skipped++;
      continue;
    }
    if (!existing) {
      run(
        db,
        `INSERT OR IGNORE INTO email_log (user_id, kind, period_key, created_at) VALUES (?, 'expiry', ?, ?)`,
        user.id,
        periodKey,
        new Date(now).toISOString(),
      );
    }

    const message = expiryEmail({ name: user.name, periodEnd: user.plan_period_end });
    try {
      const result = await mailer.send({
        to: user.email,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      run(
        db,
        `UPDATE email_log SET sent_at = ?, provider_id = ?, error = NULL
          WHERE user_id = ? AND kind = 'expiry' AND period_key = ?`,
        new Date(now).toISOString(),
        result?.id || null,
        user.id,
        periodKey,
      );
      summary.sent++;
    } catch (error) {
      run(
        db,
        `UPDATE email_log SET error = ? WHERE user_id = ? AND kind = 'expiry' AND period_key = ?`,
        String(error.message).slice(0, 300),
        user.id,
        periodKey,
      );
      summary.failed++;
      logger.error(`[reminders] failed for ${user.id}: ${error.message}`);
    }
  }

  return summary;
}

/** `npm run reminders` — safe to run from cron; the unique index does the dedupe. */
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { openDb } = await import('../db.mjs');
  const { createConfig } = await import('../config.mjs');
  const { createMailer } = await import('../mailer.mjs');
  const config = createConfig();
  const db = openDb(config.dbPath);
  const mailer = createMailer(config);
  const expired = await expireLapsedSubscriptions(db, { graceDays: config.partyGraceDays });
  const summary = await runReminderSweep({ db, config, mailer });
  console.log(JSON.stringify({ expired, ...summary }, null, 2));
}
