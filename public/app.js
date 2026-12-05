const app = document.querySelector('#app');
const tabs = document.querySelector('#tabs');
const chipSlot = document.querySelector('#account-chip');
const toastEl = document.querySelector('#toast');

const state = {
  session: null,
  playlists: [],
  playlistId: null,
  mode: 'fair',
  queue: null,
  devices: [],
  deviceId: '',
  view: 'shuffle',
  party: { bpm: 124, genres: [], minutes: 60, curve: 'steady' },
  partyResult: null,
  busy: false,
  error: null,
};

let partyTimer = null;

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);

const initials = (text) =>
  String(text || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase();

function hue(text) {
  let hash = 0;
  for (let i = 0; i < String(text).length; i++) hash = (hash * 31 + String(text).charCodeAt(i)) % 360;
  return hash;
}

const artStyle = (name) =>
  `background: linear-gradient(135deg, hsl(${hue(name)} 70% 62%), hsl(${(hue(name) + 48) % 360} 78% 48%))`;

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    const error = new Error(data?.error?.message || `Request failed (${response.status})`);
    error.code = data?.error?.code;
    error.status = response.status;
    error.details = data?.error?.details;
    throw error;
  }
  return data;
}

function toast(message, isError = false) {
  toastEl.textContent = message;
  toastEl.classList.toggle('is-error', isError);
  toastEl.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toastEl.hidden = true;
  }, isError ? 6000 : 3200);
}

function setBusy(value) {
  state.busy = value;
  document.querySelectorAll('button[data-action]').forEach((button) => {
    if (button.dataset.keepEnabled === '1') return;
    button.disabled = value;
  });
}

/* ------------------------------------------------------------------ views */

function renderAuth() {
  return `
    <section class="hero">
      <div>
        <div class="eyebrow">open source · self-hosted · no audio touched</div>
        <h1>A shuffle that <em>shares the aux</em>.</h1>
        <p class="lede">
          EDT-Shuffler reorders the playlists you already made, so the songs you have hammered
          stop crowding out the ones you keep skipping. Five modes, an explanation for every
          pick, and a Party mode that builds a set at the tempo you ask for.
        </p>
        <div class="cta-row">
          ${
            state.session?.demo
              ? `<button class="btn btn-primary" data-action="demo-start">Enter the demo library</button>
                 <span class="small muted">Demo mode is on — no Spotify account needed.</span>`
              : `<a class="btn btn-primary" href="auth/spotify/start">Continue with Spotify</a>
                 <span class="small muted">Your Spotify account is the account.</span>
                 ${
                   state.session?.googleEnabled
                     ? '<a class="btn btn-ghost" href="auth/google/start">Use Google instead</a>'
                     : ''
                 }`
          }
        </div>
        <div class="cta-row" style="margin-top:26px">
          <div class="card" style="flex:1;min-width:220px">
            <h3 class="small">Even share</h3>
            <p class="small muted">A rolling window keeps every track on the list within one play of every other.</p>
          </div>
          <div class="card" style="flex:1;min-width:220px">
            <h3 class="small">Party · 70–175 BPM</h3>
            <p class="small muted">Pick a tempo and a genre. It builds a tempo-matched set that ramps, peaks or holds.</p>
          </div>
        </div>
      </div>
      <aside class="card">
        <h3>What this build will not pretend to do</h3>
        <p class="small muted">
          Spotify closed audio-features, previews and popularity to new apps on 27&nbsp;Nov&nbsp;2024, so
          “most popular” here means <em>most played in your own account</em>.
        </p>
        <p class="small muted">
          Playback is handed to your own Spotify client, which needs Premium. EDT-Shuffler never
          streams, mixes or downloads audio.
        </p>
      </aside>
    </section>`;
}

function renderLibraryGate() {
  return `
    <section class="stack">
      <div class="card">
        <h2>Connect Spotify</h2>
        <p class="muted">EDT-Shuffler reads your playlists and tempo tags, and asks Spotify to play the order you build.</p>
        <p class="small muted">Scopes requested: playlists (read), playback state, and your last 50 plays — nothing that can change your library.</p>
        <div class="cta-row">
          <a class="btn btn-primary" href="auth/spotify/start">Connect Spotify</a>
          ${
            state.session?.demo
              ? `<button class="btn" data-action="demo-start">Use the demo library instead</button>`
              : ''
          }
        </div>
      </div>
    </section>`;
}

function renderRail() {
  const items = state.playlists
    .map(
      (playlist) => `
      <button class="playlist ${playlist.id === state.playlistId ? 'is-active' : ''}"
              data-action="select-playlist" data-id="${esc(playlist.id)}">
        <span class="art" style="${artStyle(playlist.name)}">${esc(initials(playlist.name))}</span>
        <span style="min-width:0">
          <span class="playlist-name">${esc(playlist.name)}</span>
          <span class="playlist-meta">${playlist.trackCount} tracks · ${playlist.bpmKnown}/${playlist.trackCount} with BPM</span>
        </span>
      </button>`,
    )
    .join('');

  return `
    <aside class="rail">
      <div class="rail-title">Your lists</div>
      ${items || '<p class="small muted">No playlists yet.</p>'}
      <button class="btn btn-ghost btn-sm" data-action="sync">${state.session?.demo ? 'Re-seed demo' : 'Sync from Spotify'}</button>
      <button class="btn btn-ghost btn-sm" data-action="import-recent">Import my last 50 plays</button>
    </aside>`;
}

function renderModes(modes, order) {
  return `<div class="mode-grid">${order
    .map(
      (key) => `
      <button class="mode ${state.mode === key ? 'is-active' : ''}" data-action="mode" data-mode="${key}">
        <div class="mode-name">${esc(modes[key].label)}</div>
        <div class="mode-blurb">${esc(modes[key].blurb)}</div>
      </button>`,
    )
    .join('')}</div>`;
}

function renderQueueItems(items, { party = false } = {}) {
  if (!items || items.length === 0) {
    return '<p class="small muted" style="padding:16px">Nothing to show yet.</p>';
  }
  return items
    .map(
      (item) => `
      <div class="queue-row">
        <div class="rank">${item.rank}</div>
        <span class="art" style="${artStyle(item.track.artist || item.track.name)}">${esc(
          initials(item.track.artist || item.track.name),
        )}</span>
        <div style="min-width:0">
          <div class="track-name">${esc(item.track.name)}</div>
          <div class="track-sub">${esc(item.track.artist)}${item.track.album ? ` · ${esc(item.track.album)}` : ''}</div>
        </div>
        ${
          party
            ? `<span class="bpm-pill">${esc(item.bpm)} BPM</span>`
            : `<div class="reason">${esc(item.reason)}</div>`
        }
      </div>`,
    )
    .join('');
}

function renderDevicePicker() {
  const options = state.devices
    .map((device) => `<option value="${esc(device.id)}" ${device.id === state.deviceId ? 'selected' : ''}>${esc(device.name)}${device.isActive ? ' (active)' : ''}</option>`)
    .join('');
  return `
    <select id="device-select" aria-label="Playback device">
      <option value="">This device / active</option>
      ${options}
    </select>`;
}

function renderShuffle() {
  const playlist = state.playlists.find((entry) => entry.id === state.playlistId);
  const queue = state.queue;

  return `
    <div class="layout">
      ${renderRail()}
      <section>
        ${
          !playlist
            ? `<div class="card"><h2>Pick a list</h2><p class="muted">Choose a playlist on the left to build a queue.</p></div>`
            : `
          <div class="panel-head">
            <div>
              <h2>${esc(playlist.name)}</h2>
              <p class="small muted" style="margin:2px 0 0">
                ${playlist.trackCount} tracks · ${playlist.bpmKnown} with BPM ·
                synced from ${esc(playlist.provider)}
              </p>
            </div>
            <div class="cta-row" style="flex-wrap:wrap;justify-content:flex-end">
              <button class="btn btn-ghost btn-sm" data-action="preview" data-keep-enabled="1">Reshuffle</button>
              ${
                queue
                  ? `${renderDevicePicker()}
                     ${state.session?.demo ? '' : '<button class="btn btn-ghost" data-action="save-order">Save this order</button>'}
                     <button class="btn btn-primary" data-action="apply">Play this order</button>`
                  : ''
              }
            </div>
          </div>

          ${renderModes(state.session.modes, state.session.modeOrder)}

          ${
            queue
              ? `<div class="queue">
                   ${renderQueueItems(queue.items)}
                   <div class="queue-foot">
                     <span class="small muted">${queue.items.length} tracks · seed ${esc(queue.seed)}</span>
                   </div>
                 </div>
                 ${(queue.warnings || []).map((warning) => `<div class="banner banner-warn small" style="margin-top:12px">${esc(warning)}</div>`).join('')}`
              : `<div class="card"><p class="muted small">Pick a mode to build a queue. Every row explains why it landed there.</p></div>`
          }
        `}
      </section>
    </div>`;
}

function playDemoAd(seconds = 3) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:80;display:grid;place-items:center;background:rgba(8,8,10,.9);padding:24px';
    overlay.innerHTML = `<div class="card" style="max-width:420px;text-align:center">
      <h3>Demo video</h3>
      <p class="small muted">On the live site the rewarded ad plays here. This countdown stands in for it.</p>
      <div class="dial-value" id="ad-count">${seconds}</div>
    </div>`;
    document.body.appendChild(overlay);
    let left = seconds;
    const timer = setInterval(() => {
      left -= 1;
      const label = overlay.querySelector('#ad-count');
      if (label) label.textContent = String(Math.max(left, 0));
      if (left <= 0) {
        clearInterval(timer);
        overlay.remove();
        resolve();
      }
    }, 1000);
  });
}

function renderParty() {
  const playlist = state.playlists.find((entry) => entry.id === state.playlistId);
  const result = state.partyResult;
  const entitlement = state.session.party || { allowed: false, reason: 'no_plan' };
  const bpm = state.party.bpm;

  return `
    <div class="layout">
      ${renderRail()}
      <section>
        ${
          entitlement.allowed
            ? ''
            : `<div class="lock">
                 <div>
                   <strong>Party is the paid mode.</strong>
                   <div class="small muted">
                     $1/month, or watch a short video for ${esc(state.session.ads?.unlockHours || 4)} hours.
                     One unlock per day.
                   </div>
                 </div>
                 <div class="cta-row">
                   ${
                     state.session.demo || state.session.ads?.enabled
                       ? '<button class="btn" data-action="party-unlock">Watch a video</button>'
                       : ''
                   }
                   <button class="btn btn-primary" data-action="upgrade">Upgrade to Party</button>
                 </div>
               </div>`
        }

        ${
          entitlement.allowed && entitlement.reason === 'rewarded_ad'
            ? `<div class="banner banner-accent small" style="margin-bottom:12px">
                 Unlocked with a video until ${esc(
                   new Date(entitlement.unlockUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                 )}. One unlock per day.
               </div>`
            : ''
        }

        <div class="party-grid">
          <div class="card">
            <div class="dial">
              <div class="dial-value" id="bpm-value">${bpm}<span>BPM</span></div>
              <input type="range" min="70" max="175" step="1" value="${bpm}" id="bpm" aria-label="Tempo in BPM" />
              <div class="range-ends"><span>70 · chill</span><span>175 · hard</span></div>
            </div>

            <div class="field" style="margin-top:18px">
              <span class="field-label">Genre</span>
              <div class="chips">
                ${state.session.genres
                  .map(
                    (genre) => `<button class="chip ${state.party.genres.includes(genre) ? 'is-on' : ''}"
                      data-action="genre" data-genre="${esc(genre)}">${esc(genre)}</button>`,
                  )
                  .join('')}
              </div>
            </div>

            <div class="field">
              <span class="field-label">Shape</span>
              <select id="curve">
                <option value="steady" ${state.party.curve === 'steady' ? 'selected' : ''}>Steady</option>
                <option value="ramp" ${state.party.curve === 'ramp' ? 'selected' : ''}>Ramp up</option>
                <option value="peak" ${state.party.curve === 'peak' ? 'selected' : ''}>Build to a peak</option>
              </select>
            </div>

            <div class="field">
              <span class="field-label">Length</span>
              <select id="minutes">
                ${[30, 60, 90, 120]
                  .map((minutes) => `<option value="${minutes}" ${state.party.minutes === minutes ? 'selected' : ''}>${minutes} minutes</option>`)
                  .join('')}
              </select>
            </div>

            <button class="btn btn-primary" data-action="party-build" ${playlist ? '' : 'disabled'}>
              ${playlist ? 'Build the set' : 'Pick a playlist first'}
            </button>
          </div>

          <div>
            ${
              result
                ? `<div class="queue">
                     ${renderQueueItems(result.items, { party: true })}
                     <div class="queue-foot">
                       <span class="small muted">
                         ≈ ${esc(result.totalMinutes)} min · ${result.items.length} tracks · ±${esc(result.params.tolerance)} BPM
                       </span>
                       <div class="cta-row">
                         ${renderDevicePicker()}
                         <button class="btn btn-primary" data-action="party-apply">Play this set</button>
                       </div>
                     </div>
                   </div>
                   <div class="card" style="margin-top:14px">
                     <div class="field-label">BPM coverage on this list</div>
                     <div class="meter"><div class="meter-fill" style="width:${result.bpmCoverage?.percent || 0}%"></div></div>
                     <div class="small muted">
                       ${result.bpmCoverage?.known || 0} of ${result.bpmCoverage?.total || 0} tracks have a tempo
                       (${result.bpmCoverage?.percent || 0}%). ${
                         (result.bpmCoverage?.percent || 0) < 50
                           ? 'Party sets stay thin until more tracks are tagged — import a BPM CSV.'
                           : ''
                       }
                     </div>
                   </div>
                   ${(result.warnings || []).map((warning) => `<div class="banner banner-warn small" style="margin-top:10px">${esc(warning)}</div>`).join('')}`
                : `<div class="card">
                     <h3>How the set is built</h3>
                     <p class="small muted">
                       Tempo is normalised into 70–175 BPM, so a 174 BPM drum-and-bass track counts as 87.
                       Tracks are then filtered to your window and genre, ordered along the shape you picked,
                       and spaced so no artist repeats inside three tracks.
                     </p>
                     <p class="small muted">
                       Spotify stopped exposing tempo to new apps in 2024, so tracks without a BPM tag are
                       reported as missing rather than guessed.
                     </p>
                   </div>`
            }
          </div>
        </div>
      </section>
    </div>`;
}

function renderAccount() {
  const user = state.session.user;
  const party = state.session.party;
  const periodEnd = user.periodEnd ? new Date(user.periodEnd) : null;
  const day = (date) => (date ? date.toISOString().slice(0, 10) : '—');

  return `
    <div class="stack">
      <div class="card">
        <div class="panel-head">
          <h2>Account</h2>
          <span class="pill ${party.allowed ? 'pill-on' : 'pill-off'}">
            ${party.allowed ? 'party active' : party.reason.replace(/_/g, ' ')}
          </span>
        </div>
        <div class="kv"><span>Email</span><span>${esc(user.email)}</span></div>
        <div class="kv"><span>Plan</span><span>${esc(user.plan)}</span></div>
        <div class="kv"><span>Status</span><span>${esc(user.planStatus)}</span></div>
        <div class="kv"><span>Current period ends</span><span>${day(periodEnd)}</span></div>
        <div class="kv"><span>Cancels at period end</span><span>${user.cancelAtPeriodEnd ? 'yes' : 'no'}</span></div>
        <p class="tiny muted" style="margin-top:14px">
          Email is stored for one reason: a reminder before a paid period ends.
          No newsletters, no digests, no re-engagement.
        </p>
        <div class="cta-row" style="margin-top:14px">
          ${
            party.allowed
              ? `<button class="btn" data-action="portal">Manage billing</button>`
              : `<button class="btn btn-primary" data-action="upgrade">Get Party — $1/month</button>`
          }
          <button class="btn btn-ghost" data-action="signout">Sign out</button>
        </div>
        ${
          state.session.demo
            ? `<div class="cta-row" style="margin-top:14px">
                 <button class="btn btn-ghost btn-sm" data-action="dev-billing" data-cancel="0">Simulate paid</button>
                 <button class="btn btn-ghost btn-sm" data-action="dev-billing" data-cancel="1">Simulate expired</button>
                 <span class="tiny muted">Demo only.</span>
               </div>`
            : ''
        }
      </div>

      <div class="card">
        <h3>Connections</h3>
        <div class="kv"><span>Spotify</span><span>${state.session.spotifyLinked ? 'linked' : 'not linked'}</span></div>
        <p class="tiny muted" style="margin-top:12px">
          Tempo source: <code>${esc(state.session.bpmProvider)}</code>. Spotify removed the
          audio-features endpoint for apps created after 27 Nov 2024, so BPM comes from your own tags
          unless a provider is configured.
        </p>
      </div>
    </div>`;
}

function render() {
  if (!state.session) {
    app.innerHTML = '<div class="loading">Loading…</div>';
    return;
  }

  const user = state.session.user;
  tabs.hidden = !user;

  chipSlot.innerHTML = user
    ? `<span class="pill ${state.session.party?.allowed ? 'pill-on' : ''}">${state.session.party?.allowed ? 'party' : 'free'}</span>
       <span class="small muted">${esc(user.name || user.email)}</span>`
    : '';

  if (!user) {
    app.innerHTML = renderAuth();
    return;
  }

  if (state.error) {
    app.innerHTML = `<div class="banner banner-danger">${esc(state.error)}</div><div class="cta-row"><button class="btn" data-action="reload" data-keep-enabled="1">Reload</button></div>`;
    return;
  }

  if (state.playlists.length === 0 && !state.session.spotifyLinked) {
    app.innerHTML = renderLibraryGate();
    return;
  }

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.view === state.view);
  });

  app.innerHTML =
    state.view === 'party' ? renderParty() : state.view === 'account' ? renderAccount() : renderShuffle();
}

/* --------------------------------------------------------------- loaders */

async function loadPlaylists() {
  const data = await api('api/playlists');
  state.playlists = data.playlists || [];
  if (!state.playlistId && state.playlists.length > 0) {
    state.playlistId = (state.playlists.find((entry) => entry.playable) ?? state.playlists[0]).id;
  }
}

async function loadDevices() {
  try {
    const data = await api('api/devices');
    state.devices = data.devices || [];
    const active = state.devices.find((device) => device.isActive);
    state.deviceId = active?.id || '';
  } catch {
    state.devices = [];
  }
}

async function previewShuffle() {
  if (!state.playlistId) return toast('Pick a playlist first.', true);
  setBusy(true);
  try {
    const data = await api('api/queue/preview', {
      method: 'POST',
      body: { playlistId: state.playlistId, mode: state.mode, artistGap: 3 },
    });
    state.queue = data;
  } finally {
    setBusy(false);
    render();
  }
}

async function previewParty() {
  if (!state.playlistId) return;
  setBusy(true);
  try {
    const data = await api('api/party/preview', {
      method: 'POST',
      body: {
        playlistId: state.playlistId,
        bpm: state.party.bpm,
        genres: state.party.genres,
        minutes: state.party.minutes,
        curve: state.party.curve,
      },
    });
    state.partyResult = data;
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(false);
    render();
  }
}

/* --------------------------------------------------------------- actions */

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const action = target.dataset.action;

  try {
    if (action === 'view') {
      state.view = target.dataset.view;
      if (state.view === 'party' && !state.partyResult) await previewParty();
      else render();
      return;
    }

    if (action === 'select-playlist') {
      state.playlistId = target.dataset.id;
      state.queue = null;
      state.partyResult = null;
      await previewShuffle();
      return;
    }

    if (action === 'mode') {
      state.mode = target.dataset.mode;
      await previewShuffle();
      return;
    }

    if (action === 'preview') {
      await previewShuffle();
      return;
    }

    if (action === 'apply') {
      if (!state.queue) return;
      const deviceId = document.querySelector('#device-select')?.value || '';
      setBusy(true);
      const data = await api('api/queue/apply', {
        method: 'POST',
        body: { playlistId: state.playlistId, mode: state.mode, artistGap: 3, deviceId, seed: state.queue.seed },
      });
      setBusy(false);
      toast(
        data.simulated
          ? `Queued ${data.queued} tracks (demo — no real playback).`
          : `Sent ${data.queued} tracks to Spotify${data.truncated ? ' (first 100)' : ''}.`,
      );
      return;
    }

    if (action === 'save-order') {
      if (!state.queue) return;
      const name = state.queue.playlist?.name || 'this playlist';
      if (!window.confirm(`Save this order to "${name}" in Spotify? Its current order will be replaced.`)) return;
      setBusy(true);
      try {
        const data = await api('api/playlists/save-order', {
          method: 'POST',
          body: { playlistId: state.playlistId, trackIds: state.queue.items.map((item) => item.track.id) },
        });
        toast(`Saved ${data.saved} songs to "${data.name || name}" in Spotify.`);
      } catch (error) {
        if (error.code === 'needs_permission') {
          if (window.confirm(`${error.message}\n\nGo to Spotify now?`)) window.location.href = 'auth/spotify/start';
        } else {
          toast(error.message, true);
        }
      } finally {
        setBusy(false);
      }
      return;
    }

    if (action === 'party-build') {
      await previewParty();
      return;
    }

    if (action === 'party-apply') {
      const deviceId = document.querySelector('#device-select')?.value || '';
      setBusy(true);
      try {
        const data = await api('api/party/apply', {
          method: 'POST',
          body: {
            playlistId: state.playlistId,
            bpm: state.party.bpm,
            genres: state.party.genres,
            minutes: state.party.minutes,
            curve: state.party.curve,
            deviceId,
          },
        });
        toast(data.simulated ? `Built a ${data.count}-track demo set.` : `Sent ${data.count} tracks to Spotify.`);
      } finally {
        setBusy(false);
      }
      return;
    }

    if (action === 'party-unlock') {
      if (!state.session.demo && !state.session.ads?.enabled) {
        toast('Rewarded video is not configured on this server yet.', true);
        return;
      }
      setBusy(true);
      try {
        const start = await api('api/party/unlock/start', { method: 'POST', body: {} });
        if (state.session.demo) {
          await playDemoAd(3);
        } else if (typeof window.playRewardedAd === 'function') {
          await window.playRewardedAd({ unit: start.adUnit, minSeconds: start.minSeconds });
        } else {
          throw new Error('The rewarded ad player is not loaded. See README, Rewarded unlock.');
        }
        const done = await api('api/party/unlock/complete', { method: 'POST', body: { nonce: start.nonce } });
        state.session.party = done.party;
        toast(
          `Party unlocked until ${new Date(done.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`,
        );
        render();
      } finally {
        setBusy(false);
      }
      return;
    }

    if (action === 'genre') {
      const genre = target.dataset.genre;
      state.party.genres = state.party.genres.includes(genre)
        ? state.party.genres.filter((entry) => entry !== genre)
        : [...state.party.genres, genre];
      render();
      clearTimeout(partyTimer);
      partyTimer = setTimeout(() => previewParty(), 350);
      return;
    }

    if (action === 'sync') {
      setBusy(true);
      try {
        const data = await api('api/playlists/sync', { method: 'POST' });
        await loadPlaylists();
        toast(data.skipped ? 'Demo library is already loaded.' : `Synced ${data.playlists} lists, ${data.tracks} tracks.`);
      } finally {
        setBusy(false);
        render();
      }
      return;
    }

    if (action === 'import-recent') {
      setBusy(true);
      try {
        const data = await api('api/telemetry/import-recent', { method: 'POST' });
        await loadPlaylists();
        toast(data.demo ? 'Demo mode has no Spotify history.' : `Imported ${data.imported} of ${data.scanned} recent plays.`);
      } finally {
        setBusy(false);
        render();
      }
      return;
    }

    if (action === 'upgrade') {
      setBusy(true);
      try {
        const data = await api('api/billing/checkout', { method: 'POST' });
        window.location.href = data.url;
      } catch (error) {
        setBusy(false);
        if (error.code === 'demo_mode') {
          await api('api/billing/dev-activate', { method: 'POST', body: {} });
          state.session = await api('api/session');
          toast('Demo plan activated.');
          render();
          return;
        }
        throw error;
      }
      return;
    }

    if (action === 'portal') {
      setBusy(true);
      try {
        const data = await api('api/billing/portal', { method: 'POST' });
        window.location.href = data.url;
      } finally {
        setBusy(false);
      }
      return;
    }

    if (action === 'dev-billing') {
      const cancel = target.dataset.cancel === '1';
      await api('api/billing/dev-activate', { method: 'POST', body: { cancel } });
      state.session = await api('api/session');
      toast(cancel ? 'Demo subscription cancelled.' : 'Demo subscription active.');
      render();
      return;
    }

    if (action === 'signout') {
      await api('auth/logout', { method: 'POST' });
      window.location.href = './';
      return;
    }

    if (action === 'reload') {
      window.location.href = './';
      return;
    }

    if (action === 'demo-start') {
      window.location.reload();
      return;
    }
  } catch (error) {
    setBusy(false);
    if (error.status === 402) {
      toast('Party is part of the $1/month plan.', true);
      state.view = 'party';
      render();
      return;
    }
    toast(error.message, true);
  }
});

document.addEventListener('input', (event) => {
  if (event.target.id === 'bpm') {
    state.party.bpm = Number(event.target.value);
    const label = document.querySelector('#bpm-value');
    if (label) label.innerHTML = `${state.party.bpm}<span>BPM</span>`;
    clearTimeout(partyTimer);
    partyTimer = setTimeout(() => previewParty(), 450);
  }
});

document.addEventListener('change', (event) => {
  if (event.target.id === 'curve') {
    state.party.curve = event.target.value;
    previewParty();
  }
  if (event.target.id === 'minutes') {
    state.party.minutes = Number(event.target.value);
    previewParty();
  }
  if (event.target.id === 'device-select') {
    state.deviceId = event.target.value;
  }
});

/* ----------------------------------------------------------------- boot */

(async function boot() {
  try {
    state.session = await api('api/session');
    if (state.session.user) {
      await loadPlaylists();
      await loadDevices();
      if (state.playlistId) await previewShuffle();
    }
  } catch (error) {
    state.error = error.message;
  }
  render();

  const params = new URLSearchParams(window.location.search);
  if (params.get('spotify') === 'linked') toast('Spotify linked.');
  if (params.get('billing') === 'success') toast('Party plan active.');
})();
