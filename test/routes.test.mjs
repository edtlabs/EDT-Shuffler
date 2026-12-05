import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv } from '../src/routes.mjs';
import { parseEnv } from '../src/config.mjs';

test('CSV parsing handles quotes, embedded commas, CRLF and blank lines', () => {
  const rows = parseCsv('title,artist\r\n"Dreams, pt. 2",Odette Rae\r\n\r\nRooftop Tide,"Nova, Kane"\r\n');
  assert.deepEqual(rows[0], ['title', 'artist']);
  assert.deepEqual(rows[1], ['Dreams, pt. 2', 'Odette Rae']);
  assert.deepEqual(rows[2], ['Rooftop Tide', 'Nova, Kane']);
  assert.equal(rows.length, 3);
});

test('escaped quotes survive a round trip', () => {
  const rows = parseCsv('title\n"a ""quoted"" title"\n');
  assert.deepEqual(rows[1], ['a "quoted" title']);
});

test('dotenv parsing handles comments, quotes and export-style lines', () => {
  const env = parseEnv('# comment\nPORT=9000\nNAME="with space"\nQUOTED=\'single\'\nBAD LINE\n');
  assert.equal(env.PORT, '9000');
  assert.equal(env.NAME, 'with space');
  assert.equal(env.QUOTED, 'single');
  assert.equal(env['BAD LINE'], undefined);
});
