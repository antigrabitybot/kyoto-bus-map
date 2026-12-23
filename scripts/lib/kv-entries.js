// 加工済みデータを KV の (key, value) の列にする。空の区間は書かない（書き込み回数の節約）。
import { buildStatic, buildDay, loadGtfs } from './build.js';
import { keys, PATTERN_SHARDS, patternShard } from '../../src/layout.js';

const DAY_KEEP_SEC = 2 * 86400; // 日付キーは、その日が終わってから 2 日で消える

export function dateEndEpoch(date) {
  // 日本時間 date の 24:00 を UNIX 秒で
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(4, 6));
  const d = Number(date.slice(6, 8));
  return Date.UTC(y, m - 1, d + 1) / 1000 - 9 * 3600;
}

export function makeKvEntries(files, { version, dates, includeStatic }) {
  const g = loadGtfs(files);
  const st = buildStatic(g);
  const entries = [];
  const stats = { trips: st.trips.length, patterns: st.patterns.length, stops: st.stops.length, days: {} };

  if (includeStatic) {
    // 4 番目：そのバス停から乗れる系統番号（検索結果で同名のバス停を見分けるため）
    const order = new Map(st.routeNames.map(([n], i) => [n, i]));
    const groupRoutes = (x, gi) => {
      const set = new Set();
      for (const pi of x.patterns) {
        const p = st.patterns[pi];
        const last = p.stops.length - 1;
        if (p.stops.some((si, i) => i < last && st.stops[si][4] === gi && !p.noBoard.includes(i))) set.add(st.routes[p.route][0]);
      }
      return [...set].sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
    };
    entries.push({ key: keys.stops(version), value: JSON.stringify({ stops: st.stops, groups: st.groups.map((x, gi) => [x.name, x.stops, x.patterns, groupRoutes(x, gi)]) }) });
    entries.push({ key: keys.routes(version), value: JSON.stringify({ routes: st.routes, headsigns: st.headsigns, names: st.routeNames }) });
    const shards = Array.from({ length: PATTERN_SHARDS }, () => ({}));
    st.patterns.forEach((p, i) => { shards[patternShard(i)][i] = { pts: p.pts, stops: p.stops, cut: p.cut, offs: p.offs, route: p.route, hs: p.hsAt, nb: p.noBoard, nd: p.noAlight }; });
    shards.forEach((s, i) => entries.push({ key: keys.patterns(version, i), value: JSON.stringify(s) }));
  }

  for (const date of dates) {
    const day = buildDay(st, date, g.calendar, g.calendarDates);
    const expiration = dateEndEpoch(date) + DAY_KEEP_SEC;
    let maxBucket = 0;
    let maxArr = 0;
    let n = 0;
    day.buckets.forEach((trips, b) => {
      if (!trips.length) return;
      const value = JSON.stringify(trips);
      maxBucket = Math.max(maxBucket, value.length);
      entries.push({ key: keys.bucket(version, date, b), value, expiration });
      n++;
    });
    day.arrivals.forEach((shards, h) => shards.forEach((obj, s) => {
      if (!Object.keys(obj).length) return;
      const value = JSON.stringify(obj);
      maxArr = Math.max(maxArr, value.length);
      entries.push({ key: keys.arrivals(version, date, h, s), value, expiration });
      n++;
    }));
    const peak = Math.max(0, ...day.buckets.map((b) => b.length));
    stats.days[date] = { keys: n, peakTripsPerBucket: peak, maxBucketBytes: maxBucket, maxArrivalBytes: maxArr };
  }
  return { entries, stats };
}
