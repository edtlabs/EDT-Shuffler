import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQueue, weightFor, skipPenalty, enforceArtistSpacing, MODES } from '../src/shuffle/engine.mjs';

const mkTrack = (i, artistId = `artist-${i}`) => ({
  id: `t${i}`,
  uri: `spotify:track:t${i}`,
  name: `Track ${i}`,
  artist: `Artist ${artistId}`,
  artistId,
  durationMs: 200_000,
});

const stat = (over = {}) => ({
  plays: 0,
  plays7: 0,
  plays14: 0,
  playsPrev14: 0,
  lastPlayedAt: null,
  skips: 0,
  completions: 0,
  recentPlays: 0,
  ...over,
});

test('every mode returns a permutation of the playlist', () => {
  const tracks = Array.from({ length: 25 }, (_, i) => mkTrack(i));
  const stats = new Map(tracks.map((track, i) => [track.id, stat({ plays: i % 7, recentPlays: i % 3 })]));
  for (const mode of MODES) {
    const { items } = buildQueue({ tracks, stats, mode, seed: 'perm', artistGap: 0 });
    assert.equal(items.length, tracks.length, mode);
    assert.equal(new Set(items.map((item) => item.track.id)).size, tracks.length, `${mode} duplicated a track`);
  }
});

test('the same seed reproduces the same order and a different seed does not', () => {
  const tracks = Array.from({ length: 40 }, (_, i) => mkTrack(i));
  const stats = new Map(tracks.map((track) => [track.id, stat({ plays: 3 })]));
  const a = buildQueue({ tracks, stats, mode: 'shuffle', seed: 'alpha', artistGap: 0 }).items.map((i) => i.track.id);
  const b = buildQueue({ tracks, stats, mode: 'shuffle', seed: 'alpha', artistGap: 0 }).items.map((i) => i.track.id);
  const c = buildQueue({ tracks, stats, mode: 'shuffle', seed: 'beta', artistGap: 0 }).items.map((i) => i.track.id);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('least-played mode puts never-played tracks first', () => {
  const tracks = Array.from({ length: 10 }, (_, i) => mkTrack(i));
  const stats = new Map(
    tracks.map((track, i) => [track.id, stat({ plays: i < 6 ? 20 - i : 0, recentPlays: 0 })]),
  );
  const { items } = buildQueue({ tracks, stats, mode: 'least', seed: 'least', artistGap: 0 });
  // Six tracks have plays, four do not: the four must occupy the first four slots.
  for (let position = 0; position < 4; position++) {
    assert.equal(items[position].stats.plays, 0, `position ${position} was not a never-played track`);
  }
  assert.ok(items[4].stats.plays > 0, 'the fifth slot should have moved on to played tracks');
  assert.ok(items[0].reason.includes('never played'));
});

test('popular and trending weights move in the right direction', () => {
  assert.ok(weightFor('popular', stat({ plays: 10 })) > weightFor('popular', stat({ plays: 1 })));
  assert.ok(weightFor('least', stat({ plays: 10 })) < weightFor('least', stat({ plays: 1 })));
  const rising = weightFor('trending', stat({ plays14: 8, playsPrev14: 0 }));
  const falling = weightFor('trending', stat({ plays14: 0, playsPrev14: 8 }));
  assert.ok(rising > falling);
  assert.equal(weightFor('shuffle', stat({ plays: 999 })), 1);
  assert.ok(skipPenalty('fair', stat({ plays: 4, skips: 3 })) < 1);
  assert.equal(skipPenalty('shuffle', stat({ plays: 4, skips: 3 })), 1);
});

test('fair mode balances the rolling window and never starves a heavily played track', () => {
  // Regression guard for the original bug: a lifetime-deficit scheduler starves
  // the one track with a huge history, forever. The window fixes it.
  const n = 12;
  const tracks = Array.from({ length: n }, (_, i) => mkTrack(i));
  const lifetime = new Map(tracks.map((track) => [track.id, 0]));
  lifetime.set('t0', 500);

  const windowSize = 24;
  const picked = new Map(tracks.map((track) => [track.id, 0]));
  let recent = [];

  for (let step = 0; step < 240; step++) {
    const counts = new Map();
    for (const id of recent) counts.set(id, (counts.get(id) || 0) + 1);
    const stats = new Map(
      tracks.map((track) => [track.id, stat({ plays: lifetime.get(track.id), recentPlays: counts.get(track.id) || 0 })]),
    );
    const { items } = buildQueue({ tracks, stats, mode: 'fair', seed: `step-${step}`, artistGap: 0, windowSize });
    assert.equal(items.length, n);
    const pick = items[0].track.id;
    picked.set(pick, picked.get(pick) + 1);
    recent.push(pick);
    if (recent.length > windowSize) recent.shift();
  }

  const values = [...picked.values()];
  const spread = Math.max(...values) - Math.min(...values);
  assert.ok(spread <= 2, `picks were not evenly shared: ${values.join(',')}`);
  assert.ok(picked.get('t0') >= 10, `heavily played track was starved (${picked.get('t0')} picks)`);
});

test('artist spacing keeps repeats out of a three-track window when it can', () => {
  const tracks = Array.from({ length: 30 }, (_, i) => mkTrack(i, `artist-${i % 10}`));
  const { items } = buildQueue({ tracks, stats: new Map(), mode: 'shuffle', seed: 'spacing', artistGap: 3 });
  for (let i = 1; i < items.length; i++) {
    for (let back = 1; back < 3 && i - back >= 0; back++) {
      assert.notEqual(items[i].track.artistId, items[i - back].track.artistId, `same artist at ${i} and ${i - back}`);
    }
  }
});

test('a single-artist playlist degrades gracefully instead of looping', () => {
  const tracks = Array.from({ length: 6 }, (_, i) => mkTrack(i, 'only-artist'));
  const result = buildQueue({ tracks, stats: new Map(), mode: 'fair', seed: 'solo', artistGap: 3 });
  assert.equal(result.items.length, 6);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /distinct artists/);
});

test('enforceArtistSpacing tolerates an impossible list', () => {
  const items = Array.from({ length: 4 }, (_, i) => ({ track: mkTrack(i, 'same') }));
  const out = enforceArtistSpacing(items, 3);
  assert.equal(out.length, 4);
});

test('empty and one-track playlists are handled', () => {
  assert.deepEqual(buildQueue({ tracks: [], stats: new Map() }).items, []);
  const single = buildQueue({ tracks: [mkTrack(1)], stats: new Map(), mode: 'fair' });
  assert.equal(single.items.length, 1);
  assert.throws(() => buildQueue({ tracks: [mkTrack(1)], stats: new Map(), mode: 'nope' }), /unknown shuffle mode/);
});
