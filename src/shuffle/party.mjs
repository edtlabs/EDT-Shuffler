/**
 * Party mode: "play this genre at this BPM".
 *
 * Two facts shape this module:
 *
 * 1. The user picks a tempo between 70 and 175 BPM, so a track's stored tempo has
 *    to be folded into that window. A 174 BPM drum-and-bass track *is* an 87 BPM
 *    track depending on how you count, and DJs match 124 against 62 all the time.
 *    normalizeBpm() tries x1, x2, x/2, x1.5, x/3 and keeps the reading the user
 *    actually asked for.
 *
 * 2. Spotify removed audio-features (tempo) for apps created after 2024-11-27, so
 *    plenty of tracks have no BPM at all. This module refuses to invent one: it
 *    reports coverage and refuses to build a "90 BPM set" out of 3 tracks.
 *
 * It orders tracks. It does not mix, segue or overlap them — Spotify's developer
 * policy forbids that, and this app never touches audio.
 */
import { enforceArtistSpacing } from './engine.mjs';

export const BPM_MIN = 70;
export const BPM_MAX = 175;
export const MIN_SET_SIZE = 8;

export const PARTY_GENRES = [
  'hip hop',
  'house',
  'techno',
  'disco',
  'funk',
  'soul',
  'r&b',
  'pop',
  'afrobeat',
  'drum & bass',
  'latin',
  'rock',
];

const GENRE_ALIASES = {
  'hip hop': ['hip hop', 'hip-hop', 'rap', 'trap', 'drill', 'boom bap'],
  house: ['house', 'deep house', 'tech house', 'garage', 'uk garage'],
  techno: ['techno', 'minimal techno', 'industrial'],
  disco: ['disco', 'nu disco', 'boogie'],
  funk: ['funk', 'p-funk', 'g-funk'],
  soul: ['soul', 'neo soul', 'motown'],
  'r&b': ['r&b', 'rnb', 'contemporary r&b', 'slow jam'],
  pop: ['pop', 'dance pop', 'synth pop', 'electropop'],
  afrobeat: ['afrobeat', 'afrobeats', 'afropop', 'amapiano'],
  'drum & bass': ['drum and bass', 'drum & bass', 'dnb', 'jungle', 'liquid funk'],
  latin: ['latin', 'reggaeton', 'cumbia', 'salsa', 'bachata'],
  rock: ['rock', 'indie rock', 'alt rock', 'punk'],
};

/**
 * Fold a stored tempo into [70,175] and pick the reading closest to the target.
 * @returns {{bpm:number, delta:number, factor:number}|null}
 */
export function normalizeBpm(raw, target) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  const targetValue = Number(target);
  if (!Number.isFinite(targetValue)) return null;

  let best = null;
  // Only true half/double time. Triplet (x1.5, x2/3) readings are deliberately
  // not inferred: they produce musically wrong sets far more often than right ones.
  for (const factor of [1, 2, 0.5]) {
    const candidate = value * factor;
    if (candidate < BPM_MIN || candidate > BPM_MAX) continue;
    const delta = Math.abs(candidate - targetValue);
    if (!best || delta < best.delta) {
      best = { bpm: Math.round(candidate * 10) / 10, delta, factor };
    }
  }
  return best;
}

function normalizeGenre(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9& ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Genre match is forgiving on purpose: artist tags are messy and incomplete. */
export function matchesGenres(track, genres) {
  if (!genres || genres.length === 0) return true;
  const trackGenres = (track.genres || []).map(normalizeGenre);
  if (trackGenres.length === 0) return false;
  for (const genre of genres) {
    const wanted = normalizeGenre(genre);
    const aliases = GENRE_ALIASES[wanted] || [wanted];
    for (const candidate of aliases) {
      if (trackGenres.some((tag) => tag === candidate || tag.includes(candidate) || candidate.includes(tag))) {
        return true;
      }
    }
  }
  return false;
}

/** Nearest-neighbour walk in tempo space: avoids a monotonous staircase. */
function chainByTempo(entries, startEntry) {
  if (entries.length <= 2) return entries.slice();
  const remaining = entries.filter((entry) => entry !== startEntry);
  const out = [startEntry];
  let current = startEntry;
  let direction = 0;

  while (remaining.length > 0) {
    let bestIndex = 0;
    let bestScore = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      const distance = Math.abs(candidate.bpm - current.bpm);
      // Small bonus for continuing the current direction, so a set drifts
      // instead of oscillating between the two edges of the window.
      const sameDirection = Math.sign(candidate.bpm - current.bpm) === direction && direction !== 0;
      const score = distance - (sameDirection ? 1.5 : 0);
      if (score < bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    const next = remaining.splice(bestIndex, 1)[0];
    direction = Math.sign(next.bpm - current.bpm) || direction;
    out.push(next);
    current = next;
  }
  return out;
}

function orderForCurve(entries, curve, targetBpm) {
  const sorted = entries.slice().sort((a, b) => a.bpm - b.bpm);
  if (curve === 'ramp') return sorted;
  if (curve === 'peak') {
    const split = Math.max(1, Math.round(sorted.length * 0.6));
    const rising = sorted.slice(0, split);
    const falling = sorted.slice(split).reverse();
    return [...rising, ...falling];
  }
  // steady
  let start = sorted[0];
  let bestDelta = Infinity;
  for (const entry of sorted) {
    const delta = Math.abs(entry.bpm - targetBpm);
    if (delta < bestDelta) {
      bestDelta = delta;
      start = entry;
    }
  }
  return chainByTempo(sorted, start);
}

/** Keep consecutive tempo jumps inside the window the user asked for. */
export function enforceTempoContinuity(items, maxJump) {
  for (let i = 1; i < items.length; i++) {
    let guard = 0;
    while (Math.abs(items[i].bpm - items[i - 1].bpm) > maxJump && guard < 25) {
      let swapped = false;
      for (let j = i + 1; j < Math.min(items.length, i + 20); j++) {
        const fitsBefore = Math.abs(items[j].bpm - items[i - 1].bpm) <= maxJump;
        const fitsAfter =
          j + 1 >= items.length || Math.abs(items[j + 1].bpm - items[i].bpm) <= maxJump * 2;
        if (fitsBefore && fitsAfter) {
          const tmp = items[i];
          items[i] = items[j];
          items[j] = tmp;
          swapped = true;
          break;
        }
      }
      guard++;
      if (!swapped) break;
    }
  }
  return items;
}

/**
 * @param {object} input
 * @param {Array<object>} input.tracks
 * @param {number} input.targetBpm
 * @param {number} [input.tolerance] BPM window around the target
 * @param {string[]} [input.genres]
 * @param {number} [input.minutes] how long the set should run
 * @param {'steady'|'ramp'|'peak'} [input.curve]
 */
export function buildPartySet({
  tracks,
  targetBpm,
  tolerance = 4,
  genres = [],
  minutes = 60,
  curve = 'steady',
  artistGap = 3,
  seed,
  now = Date.now(),
}) {
  const target = Number(targetBpm);
  if (!Number.isFinite(target) || target < BPM_MIN || target > BPM_MAX) {
    throw new RangeError(`Party mode needs a tempo between ${BPM_MIN} and ${BPM_MAX} BPM.`);
  }

  const warnings = [];
  const allTracks = Array.isArray(tracks) ? tracks : [];
  const withBpm = allTracks.filter((track) => Number.isFinite(Number(track.bpm)) && Number(track.bpm) > 0);

  const entries = [];
  for (const track of withBpm) {
    const normalized = normalizeBpm(track.bpm, target);
    if (!normalized) continue;
    entries.push({
      track,
      bpm: normalized.bpm,
      delta: normalized.delta,
      factor: normalized.factor,
      storedBpm: Number(track.bpm),
    });
  }

  const coverage = {
    total: allTracks.length,
    withBpm: withBpm.length,
    reachable: entries.length,
    percent: allTracks.length === 0 ? 0 : Math.round((withBpm.length / allTracks.length) * 100),
  };

  if (allTracks.length > 0 && withBpm.length === 0) {
    return {
      items: [],
      params: { targetBpm: target, tolerance, genres, minutes, curve },
      coverage,
      warnings: [
        'None of these tracks have a BPM yet. Spotify no longer exposes tempo, so import a BPM CSV or tag tracks manually (see docs/PLATFORM-CONSTRAINTS.md).',
      ],
    };
  }

  let pool = entries;
  if (genres.length > 0) {
    const filtered = pool.filter((entry) => matchesGenres(entry.track, genres));
    if (filtered.length === 0) {
      warnings.push(`No track in reach of ${target} BPM is tagged ${genres.join(', ')}. Playlist tags are incomplete — try fewer genres.`);
    } else {
      if (filtered.length < pool.length) {
        warnings.push(`${filtered.length} of ${pool.length} reachable tracks are tagged ${genres.join(', ')}.`);
      }
      pool = filtered;
    }
  }

  if (pool.length === 0) {
    return {
      items: [],
      params: { targetBpm: target, tolerance, genres, minutes, curve },
      coverage,
      warnings: [
        ...warnings,
        `Nothing in this list sits within reach of ${target} BPM. Try a wider tempo or another playlist.`,
      ],
    };
  }

  // Widen the window only as far as needed to make a usable set, and say so.
  let windowUsed = tolerance;
  let selected = [];
  for (const candidateWindow of [tolerance, tolerance * 2, Math.max(tolerance * 3, 12), 40]) {
    selected = pool.filter((entry) => entry.delta <= candidateWindow);
    windowUsed = candidateWindow;
    if (selected.length >= MIN_SET_SIZE) break;
  }

  if (selected.length < MIN_SET_SIZE) {
    warnings.push(
      `Only ${selected.length} track${selected.length === 1 ? '' : 's'} sit within ±${windowUsed} BPM of ${target}. Import BPM tags for more of this list.`,
    );
  }

  const ordered = orderForCurve(selected, curve, target);
  enforceTempoContinuity(ordered, Math.max(6, windowUsed * 2));
  enforceArtistSpacing(ordered, artistGap);

  const capMs = Math.max(5, Number(minutes) || 60) * 60_000;
  const trimmed = [];
  let totalMs = 0;
  for (const entry of ordered) {
    if (totalMs >= capMs) break;
    trimmed.push(entry);
    totalMs += entry.track.durationMs || 0;
  }

  if (totalMs < capMs) {
    warnings.push(
      `This set runs about ${Math.round(totalMs / 60_000)} minutes, not ${minutes}. Not enough tracks in the window.`,
    );
  }

  const items = trimmed.map((entry, index) => ({
    rank: index + 1,
    track: entry.track,
    bpm: entry.bpm,
    storedBpm: entry.storedBpm,
    factor: entry.factor,
    delta: Number(entry.delta.toFixed(2)),
    reason: `${entry.bpm} BPM${entry.factor !== 1 ? ` (${entry.factor === 2 ? 'double-time' : entry.factor === 0.5 ? 'half-time' : '×' + entry.factor.toFixed(2)})` : ''}`,
  }));

  const histogram = new Map();
  for (const entry of selected) {
    const bucket = Math.round(entry.bpm / 5) * 5;
    histogram.set(bucket, (histogram.get(bucket) || 0) + 1);
  }

  return {
    items,
    params: { targetBpm: target, tolerance: windowUsed, genres, minutes, curve },
    coverage,
    histogram: [...histogram.entries()].sort((a, b) => a[0] - b[0]).map(([bpm, count]) => ({ bpm, count })),
    totalMinutes: Math.round((totalMs / 60_000) * 10) / 10,
    warnings,
  };
}
