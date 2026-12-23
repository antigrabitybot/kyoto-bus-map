// 位置計算（時刻表からの推定）。
// GTFS-RT が公開されたら、同じ形の結果を返す別モジュールに差し替える。
// 入力の trip は データの v: キーの 1 要素：
//   [ref, routeIdx, headsign, patternIdx, arr[], dep[] | 0, track[t, latE5, lonE5, ...]]
// headsign は行き先番号 1 つ、または途中で変わる便の [位置, 番号, 位置, 番号, ...]。
// 時刻はすべて実日付 0 時からの秒。

export const SOURCE = 'schedule'; // GTFS-RT に切り替えたら 'realtime'

const E5 = 1e5;

// 便の進み具合。走っていなければ null。
// nextPos: 次に着く（停車中ならその）停留所の、パターン内の番号
export function tripProgress(trip, now) {
  const arr = trip[4];
  const dep = trip[5] || arr;
  const n = arr.length;
  if (now < dep[0] || now > arr[n - 1]) return null;
  // arr[i] > now となる最初の i
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] > now) hi = mid; else lo = mid + 1;
  }
  const i = lo; // 1..n （now >= dep[0] >= arr[0] なので 0 にはならない）
  if (i > 0 && now <= dep[i - 1]) return { nextPos: i - 1, atStop: true };
  if (i >= n) return { nextPos: n - 1, atStop: true };
  return { nextPos: i, atStop: false };
}

// いま車両に出ている行き先。停留所 i の表示は i を出てから次の停留所に着くまで続く
export function headsignNow(trip, prog) {
  const h = trip[2];
  if (!Array.isArray(h)) return h;
  const pos = prog.atStop ? prog.nextPos : prog.nextPos - 1;
  let cur = h[1];
  for (let k = 0; k < h.length && h[k] <= pos; k += 2) cur = h[k + 1];
  return cur;
}

// 軌跡から現在の緯度経度（度）と進行方向（度、北=0 時計回り）
export function positionOnTrack(track, now) {
  const n = track.length / 3;
  if (!n) return null;
  if (now <= track[0]) return [track[1] / E5, track[2] / E5, null];
  if (now >= track[(n - 1) * 3]) return [track[(n - 1) * 3 + 1] / E5, track[(n - 1) * 3 + 2] / E5, null];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (track[mid * 3] <= now) lo = mid; else hi = mid;
  }
  const t0 = track[lo * 3];
  const t1 = track[hi * 3];
  const r = t1 > t0 ? (now - t0) / (t1 - t0) : 0;
  const la0 = track[lo * 3 + 1];
  const lo0 = track[lo * 3 + 2];
  const la1 = track[hi * 3 + 1];
  const lo1 = track[hi * 3 + 2];
  const lat = (la0 + (la1 - la0) * r) / E5;
  const lon = (lo0 + (lo1 - lo0) * r) / E5;
  let bearing = null;
  if (la1 !== la0 || lo1 !== lo0) {
    const dy = la1 - la0;
    const dx = (lo1 - lo0) * Math.cos((lat * Math.PI) / 180);
    bearing = Math.round(((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360);
  }
  return [lat, lon, bearing];
}

// 区間内の全便から、いま走っている車両の推定位置を求める
export function estimateVehicles(trips, now) {
  const out = [];
  for (const trip of trips) {
    const prog = tripProgress(trip, now);
    if (!prog) continue;
    const pos = positionOnTrack(trip[6], now);
    if (!pos) continue;
    out.push({
      ref: trip[0],
      route: trip[1],
      headsign: headsignNow(trip, prog),
      pattern: trip[3],
      lat: pos[0],
      lon: pos[1],
      bearing: pos[2],
      nextPos: prog.nextPos,
      atStop: prog.atStop,
    });
  }
  return out;
}
