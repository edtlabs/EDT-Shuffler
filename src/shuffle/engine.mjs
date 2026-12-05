/**
 * The shuffle engine.
 *
 * Spotify does not expose per-user play counts, so every signal here comes from
 * plays this app actually observed (or backfilled from /me/player/recently-played).
 * That is deliberate: it is the only play-count data a third-party app is allowed
 * to build, and it is exactly the "played within their account" the product needs.
 *
 * Two scheduling strategies, because they answer different questions:
 *
 *   fair     deficit round-robin over a rolling window of recent plays.
 *            Guarantee: in any run of (2 x list size) consecutive picks, every
 *            track appears the same number of times, give or take one. It is a
 *            *window*, not a lifetime total, on purpose: a lifetime deficit would
 *            punish a track that was hammered last year forever, and a track can
 *            never be "paid back" because the mean keeps moving. The window is
 *            bounded, self-correcting, and never starves anything.
 *   least    strict ascending lifetime plays, with equal-play bands shuffled.
 *            "Least played" should mean the least-played track plays first; a
 *            probabilistic weight can legally put a 19-play track at the top.
 *   popular/trending
 *            weighted sampling without replacement (Efraimidis-Spirakis A-Res):
 *            key = u^(1/w), sort desc. One pass, exact weighted permutation, no
 *            rejection loop, and it never repeats a track.
 *
 * Neither strategy is allowed to hand back the same artist back-to-back, so a
 * repair pass enforces artist spacing; it degrades gracefully when a playlist is
 * mostly one artist.
 */
import { mulberry32, hashSeed, shuffleRange } from './rng.mjs';

export const MODE_INFO = {
  fair: {
    label: 'Even share',
    blurb: 'Every track gets its turn. Tracks you have played more come back later, so the whole list rotates evenly.',
  },
  popular: {
    label: 'Most played',
    blurb: 'Leans toward the tracks you actually play most. Good for a known-good background.',
  },
  trending: {
    label: 'Trending now',
    blurb: 'Lifts tracks whose plays are rising in the last two weeks compared with the two weeks before.',
  },
  least: {
    label: 'Least played',
    blurb: 'Hunts the tracks you keep scrolling past. Never-played tracks come first.',
  },
  shuffle: {
    label: 'True shuffle',
    blurb: 'Uniform random with artist spacing. No weighting at all.',
  },
};

export const MODES = Object.keys(MODE_INFO);

const EMPTY_STAT = Object.freeze({
  plays: 0,
  plays7: 0,
  plays14: 0,
  playsPrev14: 0,
  lastPlayedAt: null,
  skips: 0,
  completions: 0,
});

const DAY = 864e5;

function statOf(stats, trackId) {
  if (!stats) return EMPTY_STAT;
  const value = typeof stats.get === 'function' ? stats.get(trackId) : stats[trackId];
  return value ? { ...EMPTY_STAT, ...value } : EMPTY_STAT;
}

/** Base sampling weight for the weighted modes. */
export function weightFor(mode, stat) {
  switch (mode) {
    case 'popular':
      // Sub-linear so one anthem cannot crowd out the other 200 tracks.
      return Math.pow(1 + stat.plays, 0.65);
    case 'least':
      return 1 / Math.pow(1 + stat.plays, 1.35);
    case 'trending': {
      const momentum = (stat.plays14 + 0.5) / (stat.playsPrev14 + 1);
      return Math.min(6, Math.max(0.25, momentum));
    }
    case 'shuffle':
    case 'fair':
    default:
      return 1;
  }
}

/**
 * A track that gets skipped most of the time is a track the listener does not
 * want. True shuffle is exempt so it stays genuinely uniform.
 */
export function skipPenalty(mode, stat) {
  if (mode === 'shuffle') return 1;
  if (stat.plays < 2) return 1;
  const rate = stat.skips / stat.plays;
  return rate > 0.5 ? 0.45 : 1;
}

/**
 * Deficit round-robin.
 *
 * due = even share of the window per list track - this track's plays in the
 * window. Picking the highest `due` keeps a rolling window perfectly balanced:
 * a track that just played has a low `due` and waits its turn. Bands of 0.5 are
 * shuffled so two runs of the same list are not identical orders.
 */
export function fairOrder(entries, rand, windowSize, bandWidth = 0.5) {
  const size = Number.isFinite(windowSize) && windowSize > 0 ? windowSize : Math.max(2 * entries.length, 12);
  const target = size / entries.length;
  for (const entry of entries) {
    const played = Number.isFinite(entry.stat.recentPlays) ? entry.stat.recentPlays : entry.stat.plays;
    entry.due = target - played;
  }

  entries.sort((a, b) => {
    if (Math.abs(b.due - a.due) > 1e-9) return b.due - a.due;
    const aLast = a.stat.lastPlayedAt ?? 0;
    const bLast = b.stat.lastPlayedAt ?? 0;
    if (aLast !== bLast) return aLast - bLast; // least recently played first
    return a.track.id < b.track.id ? -1 : 1;
  });

  let start = 0;
  while (start < entries.length) {
    let end = start + 1;
    while (end < entries.length && entries[start].due - entries[end].due < bandWidth) end++;
    shuffleRange(entries, start, end, rand);
    start = end;
  }
  return entries;
}

/** Ascending play count; ties (including every never-played track) are shuffled. */
export function leastOrder(entries, rand) {
  entries.sort((a, b) => {
    if (a.stat.plays !== b.stat.plays) return a.stat.plays - b.stat.plays;
    const aLast = a.stat.lastPlayedAt ?? 0;
    const bLast = b.stat.lastPlayedAt ?? 0;
    if (aLast !== bLast) return aLast - bLast; // least recently played first
    return a.track.id < b.track.id ? -1 : 1;
  });

  let start = 0;
  while (start < entries.length) {
    let end = start + 1;
    while (end < entries.length && entries[end].stat.plays === entries[start].stat.plays) end++;
    shuffleRange(entries, start, end, rand);
    start = end;
  }
  return entries;
}

/** Efraimidis-Spirakis weighted sampling *without replacement*. */
export function weightedOrder(entries, rand) {
  for (const entry of entries) {
    const u = Math.max(rand(), 1e-9);
    entry.key = Math.pow(u, 1 / Math.max(entry.weight, 1e-6));
  }
  entries.sort((a, b) => b.key - a.key);
  return entries;
}

function violatesArtistGap(items, index, gap) {
  const artist = items[index].track.artistId || items[index].track.artist || '?';
  for (let back = 1; back < gap && index - back >= 0; back++) {
    const other = items[index - back].track.artistId || items[index - back].track.artist || '?';
    if (other === artist) return true;
  }
  return false;
}

/**
 * Greedy repair: when a track sits too close to the same artist, swap it forward
 * with the first candidate that offends nobody. Bounded lookahead keeps this
 * linear-ish; if no swap is possible the order is accepted as-is.
 */
export function enforceArtistSpacing(items, gap = 3, lookahead = 40) {
  if (gap <= 1) return items;
  for (let i = 0; i < items.length; i++) {
    let guard = 0;
    while (violatesArtistGap(items, i, gap) && guard < lookahead) {
      let swapped = false;
      for (let j = i + 1; j < Math.min(items.length, i + lookahead); j++) {
        const candidateArtist = items[j].track.artistId || items[j].track.artist || '?';
        const windowArtists = new Set();
        for (let back = 1; back < gap && i - back >= 0; back++) {
          windowArtists.add(items[i - back].track.artistId || items[i - back].track.artist || '?');
        }
        if (windowArtists.has(candidateArtist)) continue;
        // The displaced track must also be legal at position j.
        const ownArtist = items[i].track.artistId || items[i].track.artist || '?';
        let legalAtJ = true;
        for (let back = 1; back < gap && j - back >= 0; back++) {
          if (j - back === i) continue;
          const neighbour = items[j - back].track.artistId || items[j - back].track.artist || '?';
          if (neighbour === ownArtist) {
            legalAtJ = false;
            break;
          }
        }
        if (!legalAtJ) continue;
        const tmp = items[i];
        items[i] = items[j];
        items[j] = tmp;
        swapped = true;
        break;
      }
      guard++;
      if (!swapped) break;
    }
  }
  return items;
}

/** Do not open with something that just played. */
export function avoidImmediateRepeat(items, recentTrackIds = [], lookahead = 12) {
  if (!recentTrackIds.length || items.length < 2) return items;
  const recent = new Set(recentTrackIds);
  if (!recent.has(items[0].track.id)) return items;
  for (let j = 1; j < Math.min(items.length, lookahead); j++) {
    if (!recent.has(items[j].track.id)) {
      const [moved] = items.splice(j, 1);
      items.unshift(moved);
      break;
    }
  }
  return items;
}

function reasonFor(mode, stat, due, now) {
  const days = stat.lastPlayedAt ? Math.max(0, Math.round((now - stat.lastPlayedAt) / DAY)) : null;
  const last = days == null ? 'never played' : `last ${days}d ago`;
  if (mode === 'fair') {
    if (stat.plays === 0) return 'never played — first in line';
    const recent = Number.isFinite(stat.recentPlays) ? stat.recentPlays : stat.plays;
    return `${stat.plays} plays lifetime, ${recent} in the last window · ${due >= 0 ? '+' : ''}${due.toFixed(1)} vs even share`;
  }
  if (mode === 'least') {
    if (stat.plays === 0) return 'never played on this account';
    return `only ${stat.plays} ${stat.plays === 1 ? 'play' : 'plays'}, ${last}`;
  }
  if (mode === 'popular') {
    return `${stat.plays} plays, ${last}`;
  }
  if (mode === 'trending') {
    return `${stat.plays14} plays in 14d vs ${stat.playsPrev14} before`;
  }
  return last;
}

/**
 * @param {object} input
 * @param {Array<object>} input.tracks  playlist tracks (see db.playlistTracks)
 * @param {Map<string, object>} input.stats  per-track play stats
 * @param {string} input.mode  one of MODES
 * @param {string|number} [input.seed]
 * @param {number} [input.artistGap]
 * @param {string[]} [input.recentTrackIds] tracks that just played
 */
export function buildQueue({
  tracks,
  stats,
  mode = 'fair',
  seed,
  now = Date.now(),
  artistGap = 3,
  recentTrackIds = [],
  windowSize = null,
}) {
  if (!Array.isArray(tracks)) throw new TypeError('tracks must be an array');
  if (!MODE_INFO[mode]) throw new Error(`unknown shuffle mode: ${mode}`);

  if (tracks.length === 0) {
    return { mode, items: [], seed: String(seed ?? ''), warnings: ['This playlist has no tracks.'] };
  }

  const resolvedSeed = String(seed ?? `${mode}:${now}`);
  const rand = mulberry32(hashSeed(resolvedSeed));
  const warnings = [];

  const entries = tracks.map((track) => {
    const stat = statOf(stats, track.id);
    const weight = weightFor(mode, stat) * skipPenalty(mode, stat);
    return { track, stat, weight, due: 0 };
  });

  if (mode === 'fair') {
    const window = Number.isFinite(windowSize) && windowSize > 0
      ? windowSize
      : Math.min(Math.max(2 * tracks.length, 12), 400);
    fairOrder(entries, rand, window);
  } else if (mode === 'least') {
    leastOrder(entries, rand);
  } else {
    weightedOrder(entries, rand);
  }

  enforceArtistSpacing(entries, artistGap);
  avoidImmediateRepeat(entries, recentTrackIds);

  const items = entries.map((entry, index) => ({
    rank: index + 1,
    track: entry.track,
    weight: Number(entry.weight.toFixed(4)),
    due: Number(entry.due.toFixed(3)),
    stats: entry.stat,
    reason: reasonFor(mode, entry.stat, entry.due, now),
  }));

  if (artistGap > 1 && tracks.length >= artistGap) {
    const artists = new Set(tracks.map((t) => t.artistId || t.artist));
    if (artists.size * artistGap < tracks.length) {
      warnings.push(
        `Only ${artists.size} distinct artists on this list, so some artists must repeat within ${artistGap} tracks.`,
      );
    }
  }

  return { mode, seed: resolvedSeed, items, warnings };
}
