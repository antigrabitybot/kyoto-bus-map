import test from 'node:test';
import assert from 'node:assert/strict';
import { locateStopsOnLine, simplify, pointAt } from '../scripts/lib/geo.js';

test('ループ経路でも停留所を順番どおりに射影する', () => {
  // 0,0 → 100,0 → 100,100 → 0,100 → 0,0 → 200,0（出発地点を 2 回通る）
  const line = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0], [200, 0]];
  const stops = [[0, 1], [100, 50], [0, 2], [150, 0]];
  const { along } = locateStopsOnLine(line, stops);
  assert.equal(Math.round(along[0]), 0);
  assert.equal(Math.round(along[1]), 150);
  assert.equal(Math.round(along[2]), 398); // 2 回目の通過（400 付近）を採る
  assert.equal(Math.round(along[3]), 550);
  for (let i = 1; i < along.length; i++) assert.ok(along[i] >= along[i - 1]);
});

test('簡略化は端点と指定点を残す', () => {
  const pts = [[0, 0], [1, 0.1], [2, 0], [3, 0.1], [4, 0]];
  assert.deepEqual(simplify(pts, 1), [0, 4]);
  assert.deepEqual(simplify(pts, 1, [false, false, true, false, false]), [0, 2, 4]);
});

test('線上の距離から点', () => {
  const line = [[0, 0], [10, 0], [10, 10]];
  const cum = [0, 10, 20];
  assert.deepEqual(pointAt(line, cum, 15), [10, 5]);
  assert.deepEqual(pointAt(line, cum, 99), [10, 10]);
});
