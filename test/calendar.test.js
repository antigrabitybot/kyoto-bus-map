import test from 'node:test';
import assert from 'node:assert/strict';
import { activeServices, addDays, todayJst } from '../scripts/lib/calendar.js';
import { parseCsv } from '../scripts/lib/csv.js';
import { loadFixture } from './helpers.js';

const f = loadFixture();
const cal = parseCsv(f['calendar.txt']);
const cd = parseCsv(f['calendar_dates.txt']);

test('平日・土休日・祝日の差し替え', () => {
  assert.deepEqual([...activeServices('20261204', cal, cd)], ['WD']); // 金
  assert.deepEqual([...activeServices('20261205', cal, cd)], ['HD']); // 土
  assert.deepEqual([...activeServices('20261123', cal, cd)], ['HD']); // 勤労感謝の日（月）
});

test('日付計算と日本時間', () => {
  assert.equal(addDays('20261231', 1), '20270101');
  assert.equal(addDays('20260301', -1), '20260228');
  // UTC 2026-12-04 15:30 = JST 12/05 00:30
  assert.equal(todayJst(Date.UTC(2026, 11, 4, 15, 30)), '20261205');
});
