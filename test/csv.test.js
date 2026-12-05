import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parseGtfsTime } from '../scripts/lib/csv.js';

test('CSV: BOM・CRLF・引用符・空欄', () => {
  const rows = parseCsv('﻿a,b,c\r\n1,"x,y",\r\n2,"he said ""hi""","改\n行"\r\n');
  assert.deepEqual(rows, [
    { a: '1', b: 'x,y', c: '' },
    { a: '2', b: 'he said "hi"', c: '改\n行' },
  ]);
});

test('GTFS 時刻: 24時超え', () => {
  assert.equal(parseGtfsTime('25:10:00'), 90600);
  assert.equal(parseGtfsTime('08:00:30'), 28830);
  assert.equal(parseGtfsTime(''), null);
});
