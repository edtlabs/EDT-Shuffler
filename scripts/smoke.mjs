// End-to-end smoke test against a running instance. Run: node scripts/smoke.mjs
// Exits non-zero on the first failed expectation.
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
let failures = 0;
const out = [];

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

function check(name, ok, detail = '') {
  out.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const health = await call('/api/health');
check('health endpoint', health.status === 200 && health.json?.ok === true, `demo=${health.json?.demo}`);

const session = await call('/api/session');
check('demo account attached without a cookie', Boolean(session.json?.user), session.json?.user?.email ?? 'none');
check('party entitlement active', session.json?.party?.allowed === true, session.json?.party?.reason);
check('five shuffle modes exposed', Object.keys(session.json?.modes || {}).length === 5);

const lists = await call('/api/playlists');
const playlists = lists.json?.playlists || [];
check('library seeded', playlists.length >= 3, `${playlists.length} playlists`);
check('per-list BPM coverage reported', playlists.every((p) => typeof p.bpmKnown === 'number'));

const list = playlists.find((p) => p.playable) ?? playlists[0];
check('library leads with a playable list', list.playable === true, list.name);
const fair = await call('/api/queue/preview', { method: 'POST', body: { playlistId: list.id, mode: 'fair' } });
const items = fair.json?.items || [];
check('fair preview returns the whole list', items.length === list.trackCount, `${items.length}/${list.trackCount}`);
check('every row has a reason', items.every((i) => typeof i.reason === 'string' && i.reason.length > 0));
check('no duplicate tracks', new Set(items.map((i) => i.track.id)).size === items.length);

for (const mode of ['popular', 'trending', 'least', 'shuffle']) {
  const res = await call('/api/queue/preview', { method: 'POST', body: { playlistId: list.id, mode } });
  check(`mode ${mode}`, res.status === 200 && (res.json?.items?.length || 0) > 0);
}

const partyList = playlists.find((p) => /Friday/i.test(p.name)) || list;
const party = await call('/api/party/preview', {
  method: 'POST',
  body: { playlistId: partyList.id, bpm: 124, genres: ['house'], minutes: 60 },
});
const set = party.json?.items || [];
check('party builds a set at 124 BPM', set.length > 0, `${set.length} tracks, ±${party.json?.params?.tolerance} BPM`);
check('party stays inside its window', set.every((i) => Math.abs(i.bpm - 124) <= (party.json?.params?.tolerance || 4)));
check('party reports BPM coverage', typeof party.json?.bpmCoverage?.percent === 'number', `${party.json?.bpmCoverage?.percent}%`);

const apply = await call('/api/queue/apply', { method: 'POST', body: { playlistId: list.id, mode: 'fair' } });
check(
  'apply is simulated in demo',
  apply.status === 200 && apply.json?.simulated === true,
  `${apply.json?.queued ?? apply.json?.error?.code} queued`,
);

const devices = await call('/api/devices');
check('devices listed', (devices.json?.devices || []).length > 0);

const account = await call('/api/account');
check('fee breakdown exposed', account.json?.price?.fee?.effectivePercent === 33, `${account.json?.price?.fee?.effectivePercent}%`);

const badMode = await call('/api/queue/preview', { method: 'POST', body: { playlistId: list.id, mode: 'nope' } });
check('unknown mode rejected', badMode.status === 400);

const unlockStart = await call('/api/party/unlock/start', { method: 'POST', body: {} });
check(
  'rewarded unlock refuses an entitled account',
  unlockStart.status === 409 && unlockStart.json?.error?.code === 'already_entitled',
  unlockStart.json?.error?.code,
);
const unlockBad = await call('/api/party/unlock/complete', { method: 'POST', body: { nonce: 'nope' } });
check(
  'rewarded unlock rejects an unknown nonce',
  unlockBad.status === 409 && unlockBad.json?.error?.code === 'unlock_invalid',
  unlockBad.json?.error?.code,
);
await call('/api/billing/dev-activate', { method: 'POST', body: { cancel: true } });
const locked = await call('/api/party/apply', { method: 'POST', body: { playlistId: partyList.id, bpm: 124 } });
check('party blocked without a plan', locked.status === 402 && locked.json?.error?.code === 'party_locked');

await call('/api/billing/dev-activate', { method: 'POST', body: {} });
const unlocked = await call('/api/party/apply', { method: 'POST', body: { playlistId: partyList.id, bpm: 124, genres: ['house'] } });
check('party plays after re-activation', unlocked.status === 200 && unlocked.json?.simulated === true);

console.log(out.join('\n'));
console.log(`\n${out.length - failures}/${out.length} checks passed`);
process.exit(failures === 0 ? 0 : 1);
