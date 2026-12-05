import test from 'node:test';
import assert from 'node:assert/strict';
import { loadGtfs, buildStatic, buildDay } from '../scripts/lib/build.js';
import { estimateVehicles, tripProgress, positionOnTrack } from '../src/position.js';
import { BUCKET_SEC } from '../src/layout.js';
import { loadFixture } from './helpers.js';

const g = loadGtfs(loadFixture());
const st = buildStatic(g);
const at = (h, m, s = 0) => h * 3600 + m * 60 + s;
const tripsAt = (day, sec) => day.buckets[Math.floor(sec / BUCKET_SEC)];

test('停留所グループ：親駅でまとめ、同名の遠い標柱は分ける', () => {
  const groupOf = (id) => st.stops.find((s) => s[0] === id)[4];
  assert.equal(groupOf('S1'), groupOf('S1b'));
  assert.notEqual(groupOf('S1'), groupOf('S5'));
  assert.equal(st.stops.find((s) => s[0] === 'S1')[5], 'A1');
});

test('平日 08:02：T1 は七条堀川へ向かう途中（shape 上、角を曲がる前）', () => {
  const day = buildDay(st, '20261204', g.calendar, g.calendarDates);
  const vs = estimateVehicles(tripsAt(day, at(8, 2)), at(8, 2));
  assert.equal(vs.length, 2); // T1 と T3
  const t1 = vs.find((v) => st.routes[v.route][0] === '9');
  assert.equal(t1.nextPos, 1);
  assert.equal(t1.atStop, false);
  // shape は 京都駅前 → 西へ 575m → 北へ。2/5（438m）の時点では西向きの区間の上（緯度は出発地点のまま）
  assert.ok(Math.abs(t1.lat - 34.9858) < 0.0002, `lat=${t1.lat}`);
  assert.ok(t1.lon < 135.7588 && t1.lon > 135.7525, `lon=${t1.lon}`);
  assert.ok(t1.bearing > 250 && t1.bearing < 290, `bearing=${t1.bearing}`);
});

test('停車中（08:05〜08:06 は七条堀川に停車）', () => {
  const day = buildDay(st, '20261204', g.calendar, g.calendarDates);
  const t1 = tripsAt(day, at(8, 5, 30)).find((t) => st.routes[t[1]][0] === '9');
  assert.deepEqual(tripProgress(t1, at(8, 5, 30)), { nextPos: 1, atStop: true });
  const [lat, lon] = positionOnTrack(t1[6], at(8, 5, 30));
  assert.ok(Math.abs(lat - 34.9905) < 0.0001 && Math.abs(lon - 135.7525) < 0.0001);
});

test('時刻が空の停留所は距離の比で補う（T2）', () => {
  const t2 = st.trips.find((t) => t.arr[0] === at(8, 30));
  assert.ok(t2.arr[1] > at(8, 30) && t2.arr[1] < at(8, 50));
});

test('shapes が無い便は停留所間の直線（T3）', () => {
  const day = buildDay(st, '20261204', g.calendar, g.calendarDates);
  const t3 = estimateVehicles(tripsAt(day, at(8, 12)), at(8, 12)).find((v) => st.routes[v.route][0] === '50');
  // 四条堀川(08:10) → 四条烏丸(08:14) の中間
  assert.ok(Math.abs(t3.lat - 35.00345) < 0.0001, `lat=${t3.lat}`);
  assert.ok(Math.abs(t3.lon - 135.75595) < 0.0001, `lon=${t3.lon}`);
});

test('前日の 24 時超えの便は翌日 0 時台に出る（金曜の 25:00 → 土曜 01:00）', () => {
  const sat = buildDay(st, '20261205', g.calendar, g.calendarDates);
  const vs = estimateVehicles(tripsAt(sat, at(1, 0)), at(1, 0));
  assert.equal(vs.length, 1);
  assert.equal(vs[0].atStop, true);
  // 金曜 00:50 には木曜（平日）の 24:50 発が出る
  const fri = buildDay(st, '20261204', g.calendar, g.calendarDates);
  assert.equal(new Set(fri.buckets.flat().filter((t) => t[0].includes('p')).map((t) => t[0])).size, 1);
  // 日曜 00:50 には土曜（休日ダイヤ、TLATE なし）の便は出ない
  const sun = buildDay(st, '20261206', g.calendar, g.calendarDates);
  assert.equal(sun.buckets.flat().filter((t) => t[0].includes('p')).length, 0);
});

test('祝日（月曜）は土休日ダイヤ', () => {
  const day = buildDay(st, '20261123', g.calendar, g.calendarDates);
  assert.equal(estimateVehicles(tripsAt(day, at(8, 3)), at(8, 3)).length, 0);
  assert.equal(estimateVehicles(tripsAt(day, at(9, 3)), at(9, 3)).length, 1);
});

test('区間をまたいでも位置が連続する（10分の境目）', () => {
  const day = buildDay(st, '20261204', g.calendar, g.calendarDates);
  const a = estimateVehicles(tripsAt(day, at(8, 9, 59)), at(8, 9, 59)).find((v) => st.routes[v.route][0] === '9');
  const b = estimateVehicles(tripsAt(day, at(8, 10, 0)), at(8, 10, 0)).find((v) => st.routes[v.route][0] === '9');
  assert.ok(Math.abs(a.lat - b.lat) < 0.0002 && Math.abs(a.lon - b.lon) < 0.0002);
});

test('到着予想：終点は含めない', () => {
  const day = buildDay(st, '20261204', g.calendar, g.calendarDates);
  const all = day.arrivals.flat().flatMap((s) => Object.values(s)).flat();
  const s4 = st.stops.findIndex((s) => s[0] === 'S4');
  assert.equal(all.filter((e) => e[6] === s4).length, 0);
});
