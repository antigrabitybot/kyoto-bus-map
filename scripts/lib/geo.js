// 京都付近の狭い範囲を平面として扱う簡易計算（メートル）。
const R = 6371008.8;
const toRad = Math.PI / 180;

export function makeProjector(lat0) {
  const kx = Math.cos(lat0 * toRad) * R * toRad;
  const ky = R * toRad;
  return {
    toXY: (lat, lon) => [lon * kx, lat * ky],
    toLatLon: (x, y) => [y / ky, x / kx],
  };
}

export function dist(a, b) {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return Math.sqrt(dx * dx + dy * dy);
}

// 点 p を線分 ab に射影したときの [距離, 線分上の割合 0..1]
export function projectToSegment(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  let t = len2 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const q = [a[0] + vx * t, a[1] + vy * t];
  return [dist(p, q), t];
}

// Douglas-Peucker。points は [x, y] の配列。keep[i] が true の点は必ず残す。
export function simplify(points, tol, keep = null) {
  const n = points.length;
  if (n <= 2) return points.map((_, i) => i);
  const mark = new Uint8Array(n);
  mark[0] = mark[n - 1] = 1;
  if (keep) for (let i = 0; i < n; i++) if (keep[i]) mark[i] = 1;
  // 必ず残す点で区切ってから、区間ごとに簡略化する
  const anchors = [];
  for (let i = 0; i < n; i++) if (mark[i]) anchors.push(i);
  const stack = [];
  for (let k = 0; k + 1 < anchors.length; k++) stack.push([anchors[k], anchors[k + 1]]);
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = -1;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const [d] = projectToSegment(points[i], points[s], points[e]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (idx >= 0 && maxD > tol) {
      mark[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (mark[i]) out.push(i);
  return out;
}

// 停留所を経路線上に順番どおり射影し、各停留所の「線上の距離（m）」を返す。
// line は [x, y] の配列、stops も [x, y]。ループ経路で後半に吸い寄せられないよう、
// 前の停留所より先で、閾値以内に入った最初の谷を採る。
export function locateStopsOnLine(line, stops, nearTol = 60) {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + dist(line[i - 1], line[i]));
  const total = cum[cum.length - 1];
  const res = [];
  let seg = 0;
  let minAlong = 0;
  for (const p of stops) {
    let best = null;
    let found = null;
    for (let i = seg; i < line.length - 1; i++) {
      const [d, t] = projectToSegment(p, line[i], line[i + 1]);
      const along = cum[i] + t * (cum[i + 1] - cum[i]);
      if (along < minAlong - 1e-6) continue;
      if (!best || d < best.d) best = { d, i, along };
      if (d <= nearTol) {
        if (!found || d < found.d) found = { d, i, along };
      } else if (found) {
        break; // 近い区間を抜けた＝最初の谷を見つけた
      }
    }
    const pick = found || best || { i: seg, along: minAlong, d: Infinity };
    res.push(pick.along);
    seg = pick.i;
    minAlong = pick.along;
  }
  return { along: res, cum, total };
}

// 線上の距離 s の位置 [x, y]
export function pointAt(line, cum, s) {
  if (s <= 0) return line[0];
  const last = line.length - 1;
  if (s >= cum[last]) return line[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid; else hi = mid;
  }
  const segLen = cum[hi] - cum[lo];
  const t = segLen ? (s - cum[lo]) / segLen : 0;
  return [line[lo][0] + (line[hi][0] - line[lo][0]) * t, line[lo][1] + (line[hi][1] - line[lo][1]) * t];
}
