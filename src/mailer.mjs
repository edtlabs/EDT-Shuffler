/**
 * Email. Exactly one automated message exists in this product: "your Party plan
 * expires in N days". No marketing, no digests, no re-engagement.
 *
 * Transports are HTTP-only so the app needs no SMTP library. `console` is the
 * default so a fresh clone never sends real mail by accident.
 */
export function createMailer(config, { logger = console } = {}) {
  const transport = String(config.mail.transport || 'console').toLowerCase();

  async function send({ to, subject, text, html }) {
    if (!to) throw new Error('refusing to send mail without a recipient');
    if (transport === 'console') {
      logger.log(`[mail:console] to=${to} subject=${JSON.stringify(subject)}`);
      return { id: 'console', simulated: true };
    }

    if (!config.mail.apiKey && transport !== 'listmonk') {
      throw new Error(`mail transport ${transport} has no MAIL_API_KEY`);
    }

    let response;
    if (transport === 'resend') {
      response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${config.mail.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: config.mail.from, to: [to], subject, text, html }),
        signal: AbortSignal.timeout(12_000),
      });
    } else if (transport === 'postmark') {
      response = await fetch('https://api.postmarkapp.com/email', {
        method: 'POST',
        headers: { 'X-Postmark-Server-Token': config.mail.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ From: config.mail.from, To: to, Subject: subject, TextBody: text, HtmlBody: html }),
        signal: AbortSignal.timeout(12_000),
      });
    } else if (transport === 'webhook' || transport === 'listmonk') {
      if (!config.mail.endpoint) throw new Error('MAIL_ENDPOINT is required for the webhook transport');
      const headers = { 'content-type': 'application/json' };
      if (config.mail.apiKey) headers.authorization = `Bearer ${config.mail.apiKey}`;
      response = await fetch(config.mail.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ from: config.mail.from, to, subject, text, html }),
        signal: AbortSignal.timeout(12_000),
      });
    } else {
      throw new Error(`unknown MAIL_TRANSPORT: ${transport}`);
    }

    const body = await response.text();
    if (!response.ok) {
      throw new Error(`mail transport ${transport} failed: ${response.status} ${body.slice(0, 200)}`);
    }
    let id = null;
    try {
      id = JSON.parse(body)?.id ?? null;
    } catch {
      id = null;
    }
    return { id, simulated: false };
  }

  return { send, transport };
}

export function expiryEmail({ name, periodEnd, priceLabel = '$1.00/month' }) {
  const date = new Date(periodEnd);
  const when = date.toISOString().slice(0, 10);
  const subject = `Your EDT-Shuffler Party plan ends on ${when}`;
  const text = [
    `Hi ${name || 'there'},`,
    '',
    `Your Party plan (${priceLabel}) is due to end on ${when}.`,
    'Party mode — the 70–175 BPM set builder — locks when the plan lapses.',
    'Everything else keeps working, and your play history is kept.',
    '',
    'You can renew or manage billing from your account page.',
    '',
    '— EDT-Shuffler',
    '',
    'You are getting this because you have a paid plan. It is the only automated email this service sends.',
  ].join('\n');
  const html = `<p>Hi ${escapeHtml(name || 'there')},</p>
<p>Your Party plan (${escapeHtml(priceLabel)}) is due to end on <strong>${escapeHtml(when)}</strong>.</p>
<p>Party mode — the 70–175 BPM set builder — locks when the plan lapses. Everything else keeps working, and your play history is kept.</p>
<p>You can renew or manage billing from your account page.</p>
<p>— EDT-Shuffler</p>
<p style="color:#777;font-size:12px">You are getting this because you have a paid plan. It is the only automated email this service sends.</p>`;
  return { subject, text, html };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
