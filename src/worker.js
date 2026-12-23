// API ＋ 静的ファイル配信。
// ライセンス（公共交通オープンデータ基本ライセンス 第8条4項）に従い、
// 元データ（時刻表・stop_times・shapes）を復元できる形では返さない：
//  - 時刻は常にサーバーの現在時刻。任意の時刻を指定する手段は開発時だけ
//  - 返すのは「いま走っている車両」「1停留所の60分先まで」「1パターンのルート線」など必要な分だけ
//  - 件数に上限を設ける。全件を返すエンドポイントは作らない
import { estimateVehicles, tripProgress, headsignNow, SOURCE } from './position.js';
import { keys, BUCKET_SEC, groupShard, patternShard } from './layout.js';

const LIMITS = {
  vehicles: 2000,
  stopsInView: 300,
  maxViewDeg: 0.06, // これより広い範囲の停留所は返さない（拡大してもらう）
  search: 20,
  arrivals: 200,
  arrivalsPerDest: 3, // 系統＋行き先ごと。先頭から何件で切ると、混むバス停で本数の少ない系統が落ちる
  departures: 40,
  arrivalWindowSec: 60 * 60,
  nextStops: 40,
  routeNames: 400,
  routesPerRequest: 8,
  patternsPerRoute: 6,
  patternsPerStop: 200, // 京都駅前で 145 前後ある
  nearby: 5,
  segmentStops: 200,
  nearbyMeters: 800,
};
const VEHICLE_TICK_SEC = 30;
const E5 = 1e5;

// ---- 時刻 ----
export function jstNow(env, url) {
  let ms = Date.now();
  if (env.ALLOW_TIME_OVERRIDE === '1' && url.searchParams.get('at')) {
    const t = Date.parse(`${url.searchParams.get('at')}+09:00`);
    if (Number.isFinite(t)) ms = t;
  }
  const j = new Date(ms + 9 * 3600 * 1000);
  const date = j.toISOString().slice(0, 10).replaceAll('-', '');
  const sec = j.getUTCHours() * 3600 + j.getUTCMinutes() * 60 + j.getUTCSeconds();
  return { ms, date, sec };
}

function nextDate(date) {
  const t = new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8) + 1));
  return t.toISOString().slice(0, 10).replaceAll('-', '');
}

const hhmm = (sec) => {
  const s = ((sec % 86400) + 86400) % 86400;
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
};

// ---- KV 読み出し（isolate 内で短時間覚えておく）----
const memos = new WeakMap(); // KV の束ね（env.DATA）ごと
const MEMO_MAX = 64;
async function kvJson(env, key, ttlMs = 60_000) {
  let memo = memos.get(env.DATA);
  if (!memo) memos.set(env.DATA, (memo = new Map()));
  const hit = memo.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  let value;
  try {
    value = await env.DATA.get(key, { type: 'json', cacheTtl: 300 });
  } catch (e) {
    if (hit) return hit.value; // 読めなくても、覚えている古い値があれば使う
    // 無料枠（読み取り 1 日 10 万回）を超えると KV の操作がエラーになる
    if (/limit|exceed|quota|429/i.test(String(e?.message))) throw new HttpError(503, DAILY_LIMIT_MESSAGE, 'daily_limit');
    throw e;
  }
  if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value);
  memo.set(key, { value, exp: Date.now() + ttlMs });
  return value;
}

async function meta(env) {
  const m = await kvJson(env, keys.meta(), 60_000);
  if (!m) throw new HttpError(503, 'データを準備中です');
  return m;
}

const DAILY_LIMIT_MESSAGE = '本日の利用上限に達しました。日本時間 9 時に再開します。';

class HttpError extends Error {
  constructor(status, message, code = undefined) { super(message); this.status = status; this.code = code; }
}

const json = (data, { maxAge = 0, status = 200 } = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });

async function routesTable(env, ver) {
  const r = await kvJson(env, keys.routes(ver), 600_000);
  if (!r) throw new HttpError(503, 'データを準備中です');
  return r;
}
async function stopsTable(env, ver) {
  const s = await kvJson(env, keys.stops(ver), 600_000);
  if (!s) throw new HttpError(503, 'データを準備中です');
  return s;
}
async function bucketTrips(env, ver, date, sec) {
  return (await kvJson(env, keys.bucket(ver, date, Math.floor(sec / BUCKET_SEC)), 120_000)) || [];
}

// ---- ハンドラ ----
async function vehicles(env, url) {
  const m = await meta(env);
  const now = jstNow(env, url);
  const [trips, rt] = await Promise.all([bucketTrips(env, m.version, now.date, now.sec), routesTable(env, m.version)]);
  const list = estimateVehicles(trips, now.sec).slice(0, LIMITS.vehicles);
  return {
    time: hhmm(now.sec),
    source: SOURCE,
    vehicles: list.map((v) => {
      const r = rt.routes[v.route];
      return [v.ref, +v.lat.toFixed(5), +v.lon.toFixed(5), r[0], r[2], r[3], rt.headsigns[v.headsign], v.bearing];
    }),
  };
}

async function vehicleDetail(env, url, ref) {
  const m = await meta(env);
  const now = jstNow(env, url);
  const trips = await bucketTrips(env, m.version, now.date, now.sec);
  const trip = trips.find((t) => t[0] === ref);
  const prog = trip && tripProgress(trip, now.sec);
  if (!prog) throw new HttpError(404, 'この車両はいま運行していません');
  const [rt, st, pat] = await Promise.all([
    routesTable(env, m.version),
    stopsTable(env, m.version),
    kvJson(env, keys.patterns(m.version, patternShard(trip[3])), 600_000),
  ]);
  const p = pat?.[trip[3]];
  const r = rt.routes[trip[1]];
  const arr = trip[4];
  const next = [];
  for (let i = prog.nextPos; i < arr.length && next.length < LIMITS.nextStops; i++) {
    const s = st.stops[p.stops[i]];
    next.push({ name: s[1], platform: s[5], group: s[4], time: hhmm(arr[i]), min: Math.max(0, Math.round((arr[i] - now.sec) / 60)) });
  }
  return {
    ref,
    route: r[0], routeLong: r[1], color: r[2], textColor: r[3],
    headsign: rt.headsigns[headsignNow(trip, prog)],
    pattern: trip[3],
    atStop: prog.atStop,
    next,
    time: hhmm(now.sec),
  };
}

async function stopsInView(env, url) {
  const m = await meta(env);
  const b = (url.searchParams.get('bbox') || '').split(',').map(Number);
  if (b.length !== 4 || b.some((x) => !Number.isFinite(x))) throw new HttpError(400, 'bbox=南,西,北,東 を指定してください');
  const [s, w, n, e] = b;
  if (n - s > LIMITS.maxViewDeg || e - w > LIMITS.maxViewDeg) return { tooWide: true, stops: [] };
  const st = await stopsTable(env, m.version);
  const out = [];
  for (const x of st.stops) {
    const lat = x[2] / E5;
    const lon = x[3] / E5;
    if (lat < s || lat > n || lon < w || lon > e) continue;
    out.push([x[4], lat, lon, x[1], x[5]]);
    if (out.length >= LIMITS.stopsInView) break;
  }
  return { tooWide: false, stops: out };
}

// 現在地から近いバス停グループ（直線距離、徒歩 80m/分の目安）
async function nearby(env, url) {
  const m = await meta(env);
  const lat = Number(url.searchParams.get('lat') || NaN);
  const lon = Number(url.searchParams.get('lon') || NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new HttpError(400, 'lat, lon を指定してください');
  const st = await stopsTable(env, m.version);
  const kx = Math.cos((lat * Math.PI) / 180) * 111320;
  const best = new Map(); // グループ → いちばん近い標柱の距離
  for (const s of st.stops) {
    const d = Math.hypot((s[3] / E5 - lon) * kx, (s[2] / E5 - lat) * 110574);
    if (d > LIMITS.nearbyMeters) continue;
    if (!best.has(s[4]) || d < best.get(s[4])) best.set(s[4], d);
  }
  const res = [...best].sort((a, b) => a[1] - b[1]).slice(0, LIMITS.nearby)
    .map(([g, d]) => ({ group: g, name: st.groups[g][0], pos: groupPos(st, g), meters: Math.round(d), walkMin: Math.max(1, Math.round(d / 80)) }));
  return { results: res };
}

const norm = (s) => s.normalize('NFKC').replace(/[\s・･]/g, '').toLowerCase();

async function search(env, url) {
  const m = await meta(env);
  const q = norm(url.searchParams.get('q') || '');
  if (!q) return { results: [] };
  const st = await stopsTable(env, m.version);
  const res = [];
  st.groups.forEach(([name, members, , routes], gi) => {
    const nn = norm(name);
    const idx = nn.indexOf(q);
    if (idx < 0) return;
    let lat = 0;
    let lon = 0;
    for (const si of members) { lat += st.stops[si][2]; lon += st.stops[si][3]; }
    res.push({ score: (idx === 0 ? 0 : 1) * 100 + nn.length, group: gi, name, lat: lat / members.length / E5, lon: lon / members.length / E5, routes: (routes || []).slice(0, 8) });
  });
  res.sort((a, b) => a.score - b.score);
  return { results: res.slice(0, LIMITS.search).map(({ score, ...r }) => r) };
}

// 1 停留所グループに、この先 60 分で着く便（hour キーから）。走行中なら trip と進み具合も付ける
async function upcomingAt(env, m, now, gi) {
  const h = Math.floor(now.sec / 3600);
  const sh = groupShard(gi);
  const reads = [[now.date, h, 0], h < 23 ? [now.date, h + 1, 0] : [nextDate(now.date), 0, 86400]];
  const [trips, ...hours] = await Promise.all([
    bucketTrips(env, m.version, now.date, now.sec),
    ...reads.map(([d, hh]) => kvJson(env, keys.arrivals(m.version, d, hh, sh), 120_000)),
  ]);
  const running = new Map(trips.map((t) => [t[0], t]));
  const out = [];
  hours.forEach((obj, k) => {
    const shift = reads[k][2];
    for (const e of obj?.[gi] || []) {
      const t = e[0] + shift;
      if (t < now.sec || t > now.sec + LIMITS.arrivalWindowSec) continue;
      const [, ref, ri, hi, pi, pos, si, dep0] = e;
      const trip = running.get(ref);
      const prog = trip ? tripProgress(trip, now.sec) : null;
      out.push({ t, ref, ri, hi, pi, pos, si, dep0: dep0 + shift, trip: prog ? trip : null, prog });
    }
  });
  out.sort((a, b) => a.t - b.t);
  return out;
}

function arrivalRow(e, now, rt, st) {
  const r = rt.routes[e.ri];
  return {
    route: r[0], color: r[2], textColor: r[3],
    headsign: rt.headsigns[e.hi],
    platform: st.stops[e.si][5],
    time: hhmm(e.t), min: Math.max(0, Math.round((e.t - now.sec) / 60)),
    stopsAway: e.prog ? Math.max(0, e.pos - e.prog.nextPos) : null,
    status: e.prog ? 'running' : 'before', // before = 始発前
    departs: e.prog ? null : hhmm(e.dep0),
    ref: e.prog ? e.ref : null,
  };
}

async function arrivals(env, url, gi) {
  const m = await meta(env);
  const now = jstNow(env, url);
  const [st, rt] = await Promise.all([stopsTable(env, m.version), routesTable(env, m.version)]);
  const group = st.groups[gi];
  if (!group) throw new HttpError(404, '停留所が見つかりません');
  const count = new Map();
  const list = (await upcomingAt(env, m, now, gi)).filter((e) => {
    const k = `${rt.routes[e.ri][0]}|${e.hi}`;
    const n = (count.get(k) || 0) + 1;
    count.set(k, n);
    return n <= LIMITS.arrivalsPerDest;
  });
  return { name: group[0], pos: groupPos(st, gi), time: hhmm(now.sec), arrivals: list.slice(0, LIMITS.arrivals).map((e) => arrivalRow(e, now, rt, st)) };
}

// パターンをまとめて読む（シャード単位、isolate 内で覚える）
async function loadPatterns(env, ver, ids) {
  const shards = [...new Set(ids.map(patternShard))];
  const data = await Promise.all(shards.map((sh) => kvJson(env, keys.patterns(ver, sh), 600_000)));
  const byShard = new Map(shards.map((sh, i) => [sh, data[i] || {}]));
  return new Map(ids.map((pi) => [pi, byShard.get(patternShard(pi))[pi]]).filter(([, p]) => p));
}

const ll = (p) => [p[0] / E5, p[1] / E5];
const stopLL = (st, si) => [st.stops[si][2] / E5, st.stops[si][3] / E5];
// バス停グループの代表位置（標柱の平均）
function groupPos(st, gi) {
  const members = st.groups[gi][1];
  let lat = 0;
  let lon = 0;
  for (const si of members) { lat += st.stops[si][2]; lon += st.stops[si][3]; }
  return [+(lat / members.length / E5).toFixed(5), +(lon / members.length / E5).toFixed(5)];
}

// パターンの中で、バス停グループ gi から乗れる位置（終点・降車専用は除く）
function boardable(p, st, gi) {
  const out = [];
  for (let i = 0; i + 1 < p.stops.length; i++) if (st.stops[p.stops[i]][4] === gi && !p.nb?.includes(i)) out.push(i);
  return out;
}

// パターンの i 番目〜j 番目の停留所の区間の線
function segment(p, st, i, j) {
  return [stopLL(st, p.stops[i]), ...p.pts.slice(p.cut[i], p.cut[j]).map(ll), stopLL(st, p.stops[j])];
}

// パターンの i〜j 番目のバス停（グループ単位、地図に印を出す用）
function addSegmentStops(out, p, st, i, j) {
  for (let k = i; k <= j && out.size < LIMITS.segmentStops; k++) {
    const g = st.stops[p.stops[k]][4];
    if (!out.has(g)) out.set(g, [g, ...groupPos(st, g), st.groups[g][0]]);
  }
}

// i 番目の停留所から先の主な経由地（3 つまで、等間隔に選ぶ）
function viaNames(p, st, i) {
  const rest = p.stops.slice(i + 1, -1);
  if (!rest.length) return [];
  const pick = new Set();
  for (const r of [0.25, 0.5, 0.75]) pick.add(rest[Math.min(rest.length - 1, Math.floor(rest.length * r))]);
  return [...new Set([...pick].map((si) => st.stops[si][1]))];
}

// 同じ形の線を 1 本にまとめる
function dedupeLines(lines) {
  const seen = new Set();
  return lines.filter((l) => {
    const k = `${l.color}|${l.line.length}|${l.line[0]}|${l.line[l.line.length - 1]}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function pattern(env, pi) {
  const m = await meta(env);
  const [pats, st] = await Promise.all([loadPatterns(env, m.version, [pi]), stopsTable(env, m.version)]);
  const p = pats.get(pi);
  if (!p) throw new HttpError(404, 'ルートが見つかりません');
  return {
    line: p.pts.map(ll),
    stops: p.stops.map((si) => {
      const s = st.stops[si];
      return [s[4], s[2] / E5, s[3] / E5, s[1]];
    }),
  };
}

// 系統番号の一覧（番号・色だけ）
async function routeList(env) {
  const m = await meta(env);
  const rt = await routesTable(env, m.version);
  return { routes: (rt.names || []).slice(0, LIMITS.routeNames).map(([name, color, textColor]) => [name, color, textColor]) };
}

// 選んだ系統（複数）のルート線。系統ごとに便の多いパターンから数本
async function routeLines(env, url) {
  const m = await meta(env);
  const want = [...new Set((url.searchParams.get('names') || '').split(',').map((x) => x.trim()).filter(Boolean))];
  if (!want.length) return { routes: [] };
  if (want.length > LIMITS.routesPerRequest) throw new HttpError(400, `系統は ${LIMITS.routesPerRequest} 個まで選べます`);
  const rt = await routesTable(env, m.version);
  const picked = want.map((n) => (rt.names || []).find((x) => x[0] === n)).filter(Boolean);
  const ids = picked.flatMap((x) => x[3].slice(0, LIMITS.patternsPerRoute));
  const pats = await loadPatterns(env, m.version, ids);
  return {
    routes: picked.map(([name, color, textColor, pis]) => ({
      name, color, textColor,
      lines: dedupeLines(pis.slice(0, LIMITS.patternsPerRoute).map((pi) => ({ color, line: pats.get(pi)?.pts.map(ll) || [] }))).map((l) => l.line),
    })),
  };
}

// バス停を通る路線（そのバス停から先の区間）
async function groupLines(env, gi) {
  const m = await meta(env);
  const [st, rt] = await Promise.all([stopsTable(env, m.version), routesTable(env, m.version)]);
  const group = st.groups[gi];
  if (!group) throw new HttpError(404, '停留所が見つかりません');
  const ids = (group[2] || []).slice(0, LIMITS.patternsPerStop);
  const pats = await loadPatterns(env, m.version, ids);
  const lines = [];
  const names = new Map();
  const dests = new Map(); // 系統＋行き先
  const segStops = new Map();
  const order = new Map((rt.names || []).map(([n], i) => [n, i]));
  for (const pi of ids) {
    const p = pats.get(pi);
    if (!p) continue;
    const r = rt.routes[p.route];
    // 折り返し系統は同じバス停を往路と復路で 2 回通る。乗れる位置をすべて見る（終点・降車専用は除く）
    const at = boardable(p, st, gi);
    if (!at.length) continue;
    lines.push({ color: r[2], line: segment(p, st, at[0], p.stops.length - 1) });
    addSegmentStops(segStops, p, st, at[0], p.stops.length - 1);
    names.set(r[0], [r[0], r[2], r[3]]);
    for (const i of at) {
      const headsign = rt.headsigns[p.hs[i]];
      const k = `${r[0]}|${headsign}`;
      // 「四条河原町・京都駅」のように行き先表示に経由地が入っていれば、経由地は添えない
      if (!dests.has(k)) dests.set(k, { route: r[0], color: r[2], textColor: r[3], headsign, via: headsign.includes('・') ? [] : viaNames(p, st, i) });
    }
  }
  const byOrder = (a, b) => (order.get(a.route) ?? 1e9) - (order.get(b.route) ?? 1e9) || a.headsign.localeCompare(b.headsign, 'ja');
  return {
    name: group[0], pos: groupPos(st, gi),
    routes: [...names.values()].sort((a, b) => (order.get(a[0]) ?? 1e9) - (order.get(b[0]) ?? 1e9)),
    dests: [...dests.values()].sort(byOrder),
    lines: dedupeLines(lines),
    stops: [...segStops.values()],
  };
}

// 出発 → 目的：両方を順に通るパターンと、この先 60 分の出発（到着は目安）
async function plan(env, url) {
  const m = await meta(env);
  const now = jstNow(env, url);
  const idParam = (k) => (/^\d{1,6}$/.test(url.searchParams.get(k) || '') ? Number(url.searchParams.get(k)) : -1);
  const from = idParam('from');
  const to = idParam('to');
  const [st, rt] = await Promise.all([stopsTable(env, m.version), routesTable(env, m.version)]);
  const gf = st.groups[from];
  const gt = st.groups[to];
  if (!gf || !gt) throw new HttpError(404, '停留所が見つかりません');
  if (from === to) throw new HttpError(400, '出発と目的に同じバス停が選ばれています');
  const toSet = new Set(gt[2] || []);
  const cand = (gf[2] || []).filter((pi) => toSet.has(pi)).slice(0, LIMITS.patternsPerStop);
  const pats = await loadPatterns(env, m.version, cand);
  // パターンごとに、出発の位置 → 目的の位置。同じバス停を 2 回通る系統では、
  // 遠回りになる方（次に目的へ着く前に、もう一度出発のバス停を通る）を除く
  const legs = new Map(); // `${パターン}|${出発の位置}` → 区間
  for (const pi of cand) {
    const p = pats.get(pi);
    if (!p) continue;
    const g = p.stops.map((si) => st.stops[si][4]);
    const at = boardable(p, st, from);
    at.forEach((i, k) => {
      const j = g.findIndex((x, n) => n > i && x === to && !p.nd?.includes(n)); // 乗車専用の停留所では降りられない
      if (j > i && !(at[k + 1] < j)) legs.set(`${pi}|${i}`, { p, i, j });
    });
  }
  // ぐるりと回ってから着く系統（最短の 2 倍かつ 20 分以上余計にかかる）は候補から外す
  const ride = ({ p, i, j }) => p.offs[j] - p.offs[i];
  const best = Math.min(...[...legs.values()].map(ride));
  for (const [k, leg] of legs) if (ride(leg) > best * 2 && ride(leg) > best + 1200) legs.delete(k);
  const lines = [];
  const names = new Map();
  const segStops = new Map();
  for (const [, { p, i, j }] of legs) {
    const r = rt.routes[p.route];
    lines.push({ color: r[2], line: segment(p, st, i, j) });
    addSegmentStops(segStops, p, st, i, j);
    names.set(r[0], [r[0], r[2], r[3]]);
  }
  const departures = [];
  if (legs.size) {
    for (const e of await upcomingAt(env, m, now, from)) {
      const leg = legs.get(`${e.pi}|${e.pos}`);
      if (!leg) continue;
      const exact = e.trip ? e.trip[4][leg.j] : null;
      const arrive = exact ?? e.t + (leg.p.offs[leg.j] - leg.p.offs[leg.i]);
      departures.push({
        ...arrivalRow(e, now, rt, st),
        arrive: hhmm(arrive),
        arriveApprox: exact == null,
        rideMin: Math.round((arrive - e.t) / 60),
        stops: leg.j - leg.i,
      });
      if (departures.length >= LIMITS.departures) break;
    }
  }
  return { from: gf[0], to: gt[0], fromPos: groupPos(st, from), toPos: groupPos(st, to), time: hhmm(now.sec), routes: [...names.values()], lines: dedupeLines(lines), stops: [...segStops.values()], departures };
}

async function about(env) {
  const m = await meta(env);
  return { feedDate: m.feedDate, updatedAt: m.updatedAt, data: m.version, source: SOURCE, contact: env.CONTACT_URL || '' };
}

// ---- ルーティング ----
async function route(request, env, ctx) {
  const url = new URL(request.url);
  const p = url.pathname;
  if (request.method !== 'GET') throw new HttpError(405, 'GET のみ');

  if (p === '/api/vehicles') {
    // 30 秒単位で全利用者共有のキャッシュ
    const now = jstNow(env, url);
    const tick = Math.floor(now.ms / 1000 / VEHICLE_TICK_SEC);
    const override = env.ALLOW_TIME_OVERRIDE === '1' && url.searchParams.get('at');
    const cacheKey = new Request(`${url.origin}/__cache/vehicles/${tick}`);
    const cache = caches.default;
    if (!override) {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    }
    const res = json(await vehicles(env, url), { maxAge: 15 });
    if (!override) {
      const toCache = res.clone();
      toCache.headers.set('cache-control', `public, max-age=${VEHICLE_TICK_SEC}`);
      ctx.waitUntil(cache.put(cacheKey, toCache));
    }
    return res;
  }
  let mm;
  if ((mm = /^\/api\/vehicles\/([0-9]{4}[tp][0-9]{1,6})$/.exec(p))) return json(await vehicleDetail(env, url, mm[1]), { maxAge: 15 });
  if (p === '/api/stops') return json(await stopsInView(env, url), { maxAge: 600 });
  if (p === '/api/search') return json(await search(env, url), { maxAge: 600 });
  if ((mm = /^\/api\/groups\/(\d{1,6})\/arrivals$/.exec(p))) return json(await arrivals(env, url, Number(mm[1])), { maxAge: 20 });
  if ((mm = /^\/api\/patterns\/(\d{1,6})$/.exec(p))) return json(await pattern(env, Number(mm[1])), { maxAge: 600 });
  if ((mm = /^\/api\/groups\/(\d{1,6})\/lines$/.exec(p))) return json(await groupLines(env, Number(mm[1])), { maxAge: 600 });
  if (p === '/api/nearby') return json(await nearby(env, url), { maxAge: 60 });
  if (p === '/api/routes') return json(await routeList(env), { maxAge: 600 });
  if (p === '/api/routes/lines') return json(await routeLines(env, url), { maxAge: 600 });
  if (p === '/api/plan') return json(await plan(env, url), { maxAge: 20 });
  if (p === '/api/about') return json(await about(env), { maxAge: 300 });
  throw new HttpError(404, 'Not Found');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await route(request, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, code: e.code }, { status: e.status });
      console.error(e);
      return json({ error: 'サーバーエラー' }, { status: 500 });
    }
  },
};
