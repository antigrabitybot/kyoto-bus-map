// GTFS（各ファイルの文字列）から、Worker が読む加工済みデータを作る。
// 時刻はすべて「実際の日付（日本時間）の 0 時からの秒」に直す。
// 前日のサービス日で 24:00 を超える便は、翌日の 0 時台以降として扱う。
import { parseCsv, parseGtfsTime } from './csv.js';
import { activeServices, addDays } from './calendar.js';
import { makeProjector, locateStopsOnLine, pointAt, simplify } from './geo.js';
import { BUCKET_SEC, BUCKETS_PER_DAY, ARRIVAL_SHARDS, groupShard } from '../../src/layout.js';

const E5 = 1e5;
const DISPLAY_TOL_M = 6; // ルート線・軌跡の簡略化の許容誤差

export function loadGtfs(files) {
  const need = (name) => {
    if (files[name] == null) throw new Error(`${name} がありません`);
    return parseCsv(files[name]);
  };
  const opt = (name) => (files[name] == null ? [] : parseCsv(files[name]));
  return {
    stops: need('stops.txt'),
    routes: need('routes.txt'),
    trips: need('trips.txt'),
    stopTimes: need('stop_times.txt'),
    calendar: opt('calendar.txt'),
    calendarDates: opt('calendar_dates.txt'),
    shapes: opt('shapes.txt'),
  };
}

// 系統名：「市バス２０５」→「205」。番号の無い臨時便は「臨時」
export function routeLabel(name) {
  const s = String(name).normalize('NFKC').trim();
  return s.replace(/^市バス\s*/, '') || '臨時';
}

// 乗り場の表示：platform_code が無ければ stop_desc の「停留所名(北行)」から「北行」を取り出す
function platformLabel(s, name) {
  if (s.platform_code) return s.platform_code;
  const d = (s.stop_desc || '').trim();
  if (!d || d === name) return '';
  const rest = d.startsWith(name) ? d.slice(name.length).trim() : d;
  let out = rest.replace(/^[(（]+/, '');
  const count = (re) => (out.match(re) || []).length;
  while (/[)）]$/.test(out) && count(/[)）]/g) > count(/[(（]/g)) out = out.slice(0, -1);
  return out;
}

export function buildStatic(g) {
  // 停留所（標柱）。乗り場は stop_type 等を見ず、location_type 0/空 のみを対象にする
  const stopIndex = new Map();
  const stops = [];
  const byId = new Map(g.stops.map((s) => [s.stop_id, s]));
  const groupKey = new Map();
  const groups = [];
  for (const s of g.stops) {
    if (s.location_type && s.location_type !== '0') continue;
    const lat = Number(s.stop_lat);
    const lon = Number(s.stop_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const parent = s.parent_station ? byId.get(s.parent_station) : null;
    const name = s.stop_name || parent?.stop_name || s.stop_id;
    const gk = parent ? `p:${parent.stop_id}` : `n:${name}`;
    let gi = groupKey.get(gk);
    if (gi == null) {
      gi = groups.length;
      groupKey.set(gk, gi);
      groups.push({ name: parent?.stop_name || name, stops: [] });
    }
    const idx = stops.length;
    stopIndex.set(s.stop_id, idx);
    groups[gi].stops.push(idx);
    const label = platformLabel(s, name);
    stops.push([s.stop_id, name, Math.round(lat * E5), Math.round(lon * E5), gi, label]);
  }
  // 同名でも 1.5km 以上離れた標柱は別グループにする（同名の別停留所対策）
  splitFarGroups(stops, groups, 1500);

  const routeIndex = new Map();
  const routes = [];
  for (const r of g.routes) {
    routeIndex.set(r.route_id, routes.length);
    routes.push([
      routeLabel(r.route_short_name || r.route_long_name || r.route_id),
      r.route_long_name || '',
      normColor(r.route_color, '1a73e8'),
      normColor(r.route_text_color, 'ffffff'),
    ]);
  }

  // shapes
  const shapePts = new Map();
  for (const p of g.shapes) {
    let a = shapePts.get(p.shape_id);
    if (!a) shapePts.set(p.shape_id, (a = []));
    a.push([Number(p.shape_pt_sequence), Number(p.shape_pt_lat), Number(p.shape_pt_lon)]);
  }
  for (const a of shapePts.values()) a.sort((x, y) => x[0] - y[0]);

  // stop_times を trip ごとに
  const stByTrip = new Map();
  for (const st of g.stopTimes) {
    let a = stByTrip.get(st.trip_id);
    if (!a) stByTrip.set(st.trip_id, (a = []));
    a.push(st);
  }

  const lat0 = 35.0;
  const proj = makeProjector(lat0);
  const headsignIndex = new Map();
  const headsigns = [];
  const hs = (name) => {
    let i = headsignIndex.get(name);
    if (i == null) { i = headsigns.length; headsignIndex.set(name, i); headsigns.push(name); }
    return i;
  };

  const patternIndex = new Map();
  const patterns = []; // { stops:[stopIdx], line:[[x,y]], cum, along, pts:[[latE5,lonE5]], keepIdx }
  const trips = []; // { service, route, pattern, arr:[], dep:[] }

  for (const t of g.trips) {
    const sts = stByTrip.get(t.trip_id);
    if (!sts || sts.length < 2) continue;
    sts.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    const stopIdxs = [];
    let arr = [];
    let dep = [];
    let ok = true;
    for (const st of sts) {
      const si = stopIndex.get(st.stop_id);
      if (si == null) { ok = false; break; }
      stopIdxs.push(si);
      const a = parseGtfsTime(st.arrival_time);
      const d = parseGtfsTime(st.departure_time);
      arr.push(a ?? d);
      dep.push(d ?? a);
    }
    if (!ok) continue;
    const shapeId = t.shape_id && shapePts.has(t.shape_id) ? t.shape_id : '';
    // 行き先表示は走る途中で変わる（折り返し系統では復路で逆方向になる）ので、停留所ごとに持つ
    const lastStopName = stops[stopIdxs[stopIdxs.length - 1]][1];
    let cur = t.trip_headsign || '';
    const hsAt = sts.map((s) => hs((cur = s.stop_headsign || cur) || lastStopName));
    const noBoard = []; // 降車専用の位置
    sts.forEach((s, i) => { if (s.pickup_type === '1') noBoard.push(i); });
    const noAlight = []; // 乗車専用の位置
    sts.forEach((s, i) => { if (s.drop_off_type === '1') noAlight.push(i); });
    const route = routeIndex.get(t.route_id) ?? 0;
    const pkey = `${route}|${shapeId}|${stopIdxs.join(',')}|${hsAt.join(',')}|${noBoard.join(',')}|${noAlight.join(',')}`;
    let pi = patternIndex.get(pkey);
    if (pi == null) {
      pi = patterns.length;
      patternIndex.set(pkey, pi);
      patterns.push({
        ...makePattern(stopIdxs, shapeId ? shapePts.get(shapeId) : null, stops, proj),
        route, hsAt, noBoard, noAlight, hsRuns: headsignRuns(hsAt),
      });
    }
    const pat = patterns[pi];
    fillMissingTimes(arr, dep, pat.along);
    if (arr.some((x) => x == null)) continue;

    trips.push({
      service: t.service_id,
      route,
      pattern: pi,
      arr,
      dep,
    });
  }

  for (const p of patterns) {
    p.track = buildTrackTemplate(p, proj);
    // 簡略化後の頂点のうち、各停留所より手前にあるものの数（区間の切り出しに使う）
    p.cut = p.along.map((s) => p.keep.filter((k) => p.cum[k] < s).length);
  }
  const routeNames = indexPatterns(stops, groups, routes, patterns, trips);

  return { stops, groups, routes, routeNames, headsigns, patterns, trips };
}

// 経路検索・絞り込み用の索引
//  - パターンごと：便の数、始発からの所要秒（中央値＝目安）
//  - バス停グループごと：通るパターン
//  - 系統番号ごと：パターン（便の多い順）
function indexPatterns(stops, groups, routes, patterns, trips) {
  const offsets = patterns.map(() => []);
  for (const p of patterns) p.trips = 0;
  for (const t of trips) {
    const p = patterns[t.pattern];
    p.trips++;
    offsets[t.pattern].push(t.arr.map((x) => x - t.dep[0]));
  }
  patterns.forEach((p, pi) => {
    const list = offsets[pi];
    p.offs = p.stops.map((_, i) => (list.length ? median(list.map((o) => o[i])) : 0));
  });
  for (const g of groups) g.patterns = [];
  patterns.forEach((p, pi) => {
    if (!p.trips) return;
    const seen = new Set();
    for (const si of p.stops) {
      const gi = stops[si][4];
      if (!seen.has(gi)) { seen.add(gi); groups[gi].patterns.push(pi); }
    }
  });
  const byName = new Map();
  patterns.forEach((p, pi) => {
    if (!p.trips) return;
    const r = routes[p.route];
    let e = byName.get(r[0]);
    if (!e) byName.set(r[0], (e = { name: r[0], color: r[2], textColor: r[3], patterns: [] }));
    e.patterns.push([pi, p.trips]);
  });
  const naturalNum = (s) => {
    const m = /^(\D*)(\d+)(.*)$/.exec(s);
    return m ? [m[1], Number(m[2]), m[3]] : [s, Infinity, ''];
  };
  const routeNames = [];
  for (const e of [...byName.values()].sort((a, b) => {
    const [ap, an, as] = naturalNum(a.name);
    const [bp, bn, bs] = naturalNum(b.name);
    return ap.localeCompare(bp, 'ja') || an - bn || as.localeCompare(bs, 'ja');
  })) {
    e.patterns.sort((a, b) => b[1] - a[1]);
    routeNames.push([e.name, e.color, e.textColor, e.patterns.map(([pi]) => pi)]);
  }
  return routeNames;
}

// 停留所ごとの行き先を [位置, 行き先, 位置, 行き先, ...] に縮める。変わらなければ番号 1 つ
function headsignRuns(hsAt) {
  const runs = [];
  hsAt.forEach((h, i) => { if (!i || h !== hsAt[i - 1]) runs.push(i, h); });
  return runs.length === 2 ? runs[1] : runs;
}

function median(a) {
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

function normColor(c, fallback) {
  return /^[0-9a-fA-F]{6}$/.test(c || '') ? c.toLowerCase() : fallback;
}

function splitFarGroups(stops, groups, maxM) {
  const proj = makeProjector(35.0);
  const n0 = groups.length;
  for (let gi = 0; gi < n0; gi++) {
    const g = groups[gi];
    if (g.stops.length < 2) continue;
    const clusters = [];
    for (const si of g.stops) {
      const [x, y] = proj.toXY(stops[si][2] / E5, stops[si][3] / E5);
      let c = clusters.find((c) => Math.hypot(c.x - x, c.y - y) <= maxM);
      if (!c) clusters.push((c = { x, y, stops: [] }));
      c.stops.push(si);
    }
    if (clusters.length < 2) continue;
    g.stops = clusters[0].stops;
    for (let k = 1; k < clusters.length; k++) {
      const ni = groups.length;
      groups.push({ name: g.name, stops: clusters[k].stops });
      for (const si of clusters[k].stops) stops[si][4] = ni;
    }
  }
}

function makePattern(stopIdxs, shape, stops, proj) {
  const stopXY = stopIdxs.map((si) => proj.toXY(stops[si][2] / E5, stops[si][3] / E5));
  let line;
  let along;
  let cum;
  if (shape && shape.length >= 2) {
    line = shape.map(([, lat, lon]) => proj.toXY(lat, lon));
    const loc = locateStopsOnLine(line, stopXY);
    along = loc.along;
    cum = loc.cum;
  } else {
    line = stopXY.slice();
    cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    along = cum.slice();
  }
  const keep = simplify(line, DISPLAY_TOL_M);
  const pts = keep.map((i) => {
    const [lat, lon] = proj.toLatLon(line[i][0], line[i][1]);
    return [Math.round(lat * E5), Math.round(lon * E5)];
  });
  return { stops: stopIdxs, line, cum, along, keep, pts };
}

// 時刻が空の停留所（timepoint=0 等）を距離の比で埋める
function fillMissingTimes(arr, dep, along) {
  const n = arr.length;
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (arr[i] == null) continue;
    if (prev >= 0 && i - prev > 1) {
      const t0 = dep[prev];
      const t1 = arr[i];
      const d0 = along[prev];
      const d1 = along[i];
      for (let k = prev + 1; k < i; k++) {
        const r = d1 > d0 ? (along[k] - d0) / (d1 - d0) : (k - prev) / (i - prev);
        arr[k] = dep[k] = Math.round(t0 + (t1 - t0) * r);
      }
    }
    prev = i;
  }
}

// 型紙：停留所間ごとに、間に入る簡略化済み頂点の [線上の割合, latE5, lonE5]
function buildTrackTemplate(p, proj) {
  const seg = [];
  const keepAlong = p.keep.map((i) => p.cum[i]);
  const ll = (s) => {
    const [x, y] = pointAt(p.line, p.cum, s);
    const [lat, lon] = proj.toLatLon(x, y);
    return [Math.round(lat * E5), Math.round(lon * E5)];
  };
  const stopLL = p.along.map(ll);
  for (let i = 0; i + 1 < p.along.length; i++) {
    const a = p.along[i];
    const b = p.along[i + 1];
    const mids = [];
    if (b > a) {
      for (let k = 0; k < keepAlong.length; k++) {
        const s = keepAlong[k];
        if (s > a + 1 && s < b - 1) {
          const [la, lo] = p.pts[k];
          mids.push([(s - a) / (b - a), la, lo]);
        }
      }
    }
    seg.push(mids);
  }
  return { stopLL, seg };
}

// 1便の軌跡 [t, latE5, lonE5, ...]（t は実日付 0 時からの秒）
export function tripTrack(trip, pattern, offset) {
  const out = [];
  const { stopLL, seg } = pattern.track;
  const n = trip.arr.length;
  for (let i = 0; i < n; i++) {
    const [la, lo] = stopLL[i];
    out.push(trip.arr[i] - offset, la, lo);
    if (trip.dep[i] > trip.arr[i]) out.push(trip.dep[i] - offset, la, lo);
    if (i + 1 < n) {
      const t0 = trip.dep[i];
      const t1 = trip.arr[i + 1];
      for (const [r, mla, mlo] of seg[i]) out.push(Math.round(t0 + (t1 - t0) * r) - offset, mla, mlo);
    }
  }
  return out;
}

// 軌跡のうち [from, to] の区間と、その前後 1 点だけを残す
export function clipTrack(track, from, to) {
  const n = track.length / 3;
  let s = 0;
  while (s + 1 < n && track[(s + 1) * 3] <= from) s++;
  let e = n - 1;
  while (e - 1 >= 0 && track[(e - 1) * 3] >= to) e--;
  return track.slice(s * 3, (e + 1) * 3);
}

// 実日付 date の分。前日のサービス日の 24 時以降も含める。
export function buildDay(st, date, calendar, calendarDates) {
  const buckets = Array.from({ length: BUCKETS_PER_DAY }, () => []);
  const arrivals = Array.from({ length: 24 }, () => Array.from({ length: ARRIVAL_SHARDS }, () => ({})));
  const sources = [
    { svcDate: date, offset: 0 },
    { svcDate: addDays(date, -1), offset: 86400 },
  ];
  let tripNo = 0;
  for (const { svcDate, offset } of sources) {
    const active = activeServices(svcDate, calendar, calendarDates);
    for (const trip of st.trips) {
      if (!active.has(trip.service)) continue;
      const start = trip.dep[0] - offset;
      const end = trip.arr[trip.arr.length - 1] - offset;
      if (end < 0 || start >= 86400) continue;
      const ref = `${date.slice(4)}${offset ? 'p' : 't'}${tripNo++}`;
      const pat = st.patterns[trip.pattern];
      const track = tripTrack(trip, pat, offset);
      const arr = trip.arr.map((x) => x - offset);
      const dep = trip.dep.map((x) => x - offset);
      const sameDep = dep.every((x, i) => x === arr[i]);
      const b0 = Math.max(0, Math.floor(start / BUCKET_SEC));
      const b1 = Math.min(BUCKETS_PER_DAY - 1, Math.floor(end / BUCKET_SEC));
      for (let b = b0; b <= b1; b++) {
        const from = b * BUCKET_SEC;
        buckets[b].push([ref, trip.route, pat.hsRuns, trip.pattern, arr, sameDep ? 0 : dep, clipTrack(track, from, from + BUCKET_SEC)]);
      }
      const pstops = pat.stops;
      for (let i = 0; i + 1 < arr.length; i++) { // 終点は乗る人がいないので除く
        if (pat.noBoard.includes(i)) continue; // 降車専用
        const t = arr[i];
        if (t < 0 || t >= 86400) continue;
        const gi = st.stops[pstops[i]][4];
        const shard = arrivals[Math.floor(t / 3600)][groupShard(gi)];
        (shard[gi] ||= []).push([t, ref, trip.route, pat.hsAt[i], trip.pattern, i, pstops[i], dep[0]]);
      }
    }
  }
  for (const hour of arrivals) for (const shard of hour) for (const k in shard) shard[k].sort((a, b) => a[0] - b[0]);
  return { buckets, arrivals };
}
