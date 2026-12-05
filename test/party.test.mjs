import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPartySet, normalizeBpm, matchesGenres, BPM_MIN, BPM_MAX } from '../src/shuffle/party.mjs';

const track = (id, bpm, genres, artistId = id) => ({
  id,
  name: id,
  artist: artistId,
  artistId,
  durationMs: 240_000,
  bpm,
  genres,
});

test('half/double time is folded into the 70-175 window', () => {
  assert.equal(normalizeBpm(174, 87).bpm, 87);
  assert.equal(normalizeBpm(87, 174).bpm, 174);
  assert.equal(normalizeBpm(124, 124).bpm, 124);
  assert.equal(normalizeBpm(124, 124).factor, 1);
  assert.equal(normalizeBpm(0, 120), null);
  assert.equal(normalizeBpm(20, 120), null, 'nothing in 70-175 should come from 20 BPM');
  assert.equal(normalizeBpm(null, 120), null);
});

test('party sets stay inside the requested tempo window', () => {
  const tracks = Array.from({ length: 20 }, (_, i) => track(`t${i}`, 120 + (i % 9) - 4, ['house'], `artist-${i}`));
  const set = buildPartySet({ tracks, targetBpm: 124, tolerance: 4, minutes: 60, curve: 'steady' });
  assert.ok(set.items.length >= 8, `expected a usable set, got ${set.items.length}`);
  for (const item of set.items) {
    assert.ok(item.bpm >= BPM_MIN && item.bpm <= BPM_MAX);
    assert.ok(Math.abs(item.bpm - 124) <= 4, `${item.bpm} is outside the window`);
  }
  assert.equal(set.coverage.percent, 100);
});

test('a set without BPM data reports the gap instead of inventing tempo', () => {
  const tracks = [track('a', null, ['house']), track('b', null, ['house'])];
  const set = buildPartySet({ tracks, targetBpm: 120, minutes: 30 });
  assert.equal(set.items.length, 0);
  assert.equal(set.coverage.withBpm, 0);
  assert.match(set.warnings[0], /no longer exposes tempo|BPM/i);
});

test('out-of-range tempo is rejected loudly', () => {
  assert.throws(() => buildPartySet({ tracks: [], targetBpm: 200 }), /between 70 and 175/);
  assert.throws(() => buildPartySet({ tracks: [], targetBpm: 69 }), /between 70 and 175/);
});

test('genre filtering narrows the pool and says so', () => {
  const tracks = [
    ...Array.from({ length: 6 }, (_, i) => track(`h${i}`, 124, ['house'], `ha-${i}`)),
    ...Array.from({ length: 6 }, (_, i) => track(`r${i}`, 125, ['rock'], `ra-${i}`)),
  ];
  const set = buildPartySet({ tracks, targetBpm: 124, tolerance: 3, genres: ['house'], minutes: 60 });
  assert.ok(set.items.every((item) => item.track.id.startsWith('h')));
  assert.ok(set.warnings.some((warning) => /tagged house/.test(warning)));
});

test('genre matching is forgiving about aliases and case', () => {
  assert.equal(matchesGenres({ genres: ['Drum & Bass', 'jungle'] }, ['drum & bass']), true);
  assert.equal(matchesGenres({ genres: ['hip-hop'] }, ['hip hop']), true);
  assert.equal(matchesGenres({ genres: ['polka'] }, ['house']), false);
  assert.equal(matchesGenres({ genres: [] }, ['house']), false);
  assert.equal(matchesGenres({ genres: [] }, []), true);
});

test('consecutive tempo jumps stay bounded and artists do not repeat inside three', () => {
  const tracks = Array.from({ length: 30 }, (_, i) => track(`t${i}`, 118 + (i % 11), ['house'], `artist-${i % 8}`));
  const set = buildPartySet({ tracks, targetBpm: 124, tolerance: 6, minutes: 90, curve: 'ramp' });
  for (let i = 1; i < set.items.length; i++) {
    const jump = Math.abs(set.items[i].bpm - set.items[i - 1].bpm);
    assert.ok(jump <= 12, `tempo jumped ${jump} BPM at position ${i}`);
  }
  for (let i = 1; i < set.items.length; i++) {
    for (let back = 1; back < 3 && i - back >= 0; back++) {
      assert.notEqual(set.items[i].track.artistId, set.items[i - back].track.artistId);
    }
  }
});

test('the peak curve rises then falls', () => {
  const tracks = Array.from({ length: 20 }, (_, i) => track(`t${i}`, 110 + i, ['techno'], `a-${i}`));
  const set = buildPartySet({ tracks, targetBpm: 120, tolerance: 20, minutes: 90, curve: 'peak' });
  const values = set.items.map((item) => item.bpm);
  const peakIndex = values.indexOf(Math.max(...values));
  assert.ok(peakIndex > 0 && peakIndex < values.length - 1, 'peak should not be at an edge');
});
