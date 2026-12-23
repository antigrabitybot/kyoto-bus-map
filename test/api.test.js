import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEntries } from '../scripts/lib/entries.js';
import { loadFixture, fakeEnv } from './helpers.js';

const { default: worker } = await import('../src/api.js');

const files = loadFixture();
const { entries } = makeEntries(files, { version: 'v1', dates: ['20261204', '20261205'], includeStatic: true });
entries.push({ key: 'meta', value: JSON.stringify({ version: 'v1', feedDate: '20261110', dates: ['20261204'], updatedAt: 'x' }) });
const env = fakeEnv(entries, { CONTACT_URL: 'https://example.com/issues' });
const get = async (path) => {
  const res = await worker.fetch(new Request(`https://x${path}`), env);
  return { status: res.status, body: await res.json() };
};

test('車両一覧', async () => {
  const { status, body } = await get('/api/vehicles?at=2026-12-04T08:03');
  assert.equal(status, 200);
  assert.equal(body.time, '08:03');
  assert.equal(body.vehicles.length, 2);
  const nine = body.vehicles.find((v) => v[3] === '9');
  assert.equal(nine[4], 'ff0000');
  assert.equal(nine[6], '四条堀川');
});

test('時刻指定は開発時だけ（本番は無視する）', async () => {
  const prod = { ...env, ALLOW_TIME_OVERRIDE: undefined };
  const res = await worker.fetch(new Request('https://x/api/vehicles?at=2026-12-04T08:03'), prod);
  const body = await res.json();
  assert.notEqual(body.time, '08:03');
});

test('車両の詳細：次の停留所と到着予想', async () => {
  const list = (await get('/api/vehicles?at=2026-12-04T08:03')).body.vehicles;
  const ref = list.find((v) => v[3] === '9')[0];
  const { status, body } = await get(`/api/vehicles/${ref}?at=2026-12-04T08:03`);
  assert.equal(status, 200);
  assert.deepEqual(body.next.map((n) => [n.name, n.time, n.min]), [['七条堀川', '08:05', 2], ['四条堀川', '08:15', 12]]);
  assert.equal((await get(`/api/vehicles/${ref}?at=2026-12-04T09:30`)).status, 404);
});

test('停留所の到着予想：あと何停・何分・始発前', async () => {
  // 四条堀川：50系統は途中停留所、9系統は終点なので出ない
  let gi = (await get('/api/search?q=四条堀川')).body.results[0].group;
  let body = (await get(`/api/groups/${gi}/arrivals?at=2026-12-04T08:03`)).body;
  assert.equal(body.name, '四条堀川');
  assert.deepEqual(body.arrivals.map((a) => [a.route, a.time, a.min, a.stopsAway, a.status]), [['50', '08:10', 7, 0, 'running']]);
  // 七条堀川：走行中の T1（次に到着＝あと0停）と、始発前の T2
  gi = (await get('/api/search?q=七条堀川')).body.results[0].group;
  body = (await get(`/api/groups/${gi}/arrivals?at=2026-12-04T08:03`)).body;
  const rows = body.arrivals.map((a) => [a.route, a.min, a.stopsAway, a.status, a.departs]);
  assert.deepEqual(rows[0], ['9', 2, 0, 'running', null]);
  assert.deepEqual(rows[1].slice(0, 1).concat(rows[1].slice(2)), ['9', null, 'before', '08:30']);
  assert.ok(rows[1][1] > 30 && rows[1][1] < 40);
});

test('検索は同名グループを返し、件数に上限', async () => {
  const { body } = await get('/api/search?q=京都駅');
  assert.equal(body.results.length, 2); // 京都駅前（親駅）と 遠い同名
  assert.ok(body.results.length <= 20);
});

test('停留所：範囲が広すぎると返さない', async () => {
  const wide = await get('/api/stops?bbox=34.9,135.7,35.1,135.8');
  assert.equal(wide.body.tooWide, true);
  assert.equal(wide.body.stops.length, 0);
  const ok = await get('/api/stops?bbox=34.98,135.75,35.01,135.76');
  assert.ok(ok.body.stops.length >= 4);
});

test('ルート線：1パターン分だけ', async () => {
  const list = (await get('/api/vehicles?at=2026-12-04T08:03')).body.vehicles;
  const ref = list.find((v) => v[3] === '9')[0];
  const d = (await get(`/api/vehicles/${ref}?at=2026-12-04T08:03`)).body;
  const { body } = await get(`/api/patterns/${d.pattern}`);
  assert.equal(body.stops.length, 3);
  assert.ok(body.line.length >= 3);
});

test('全件ダンプにつながる入口は無い', async () => {
  for (const p of ['/api/stops', '/api/trips', '/api/stop_times', '/api/shapes', '/api/patterns', '/api/vehicles/../meta']) {
    const r = await get(p);
    assert.ok(r.status >= 400, p);
  }
});

test('データ未投入なら 503', async () => {
  const empty = fakeEnv([]);
  const res = await worker.fetch(new Request('https://x/api/vehicles'), empty);
  assert.equal(res.status, 503);
});

test('データの読み出しに失敗したら 500', async () => {
  const errEnv = fakeEnv([]);
  errEnv.DATA = { async get() { throw new Error('network down'); } };
  const res = await worker.fetch(new Request('https://x/api/vehicles'), errEnv);
  assert.equal(res.status, 500);
});

const groupId = async (q) => (await get(`/api/search?q=${encodeURIComponent(q)}`)).body.results[0].group;

test('系統の一覧と、選んだ系統の線', async () => {
  const list = (await get('/api/routes')).body.routes;
  assert.deepEqual(list.map((r) => r[0]), ['9', '50']);
  const { body } = await get('/api/routes/lines?names=9,50');
  assert.deepEqual(body.routes.map((r) => r.name), ['9', '50']);
  assert.ok(body.routes[0].lines[0].length >= 3);
  const many = await get(`/api/routes/lines?names=${Array.from({ length: 9 }, (_, i) => i).join(',')}`);
  assert.equal(many.status, 400);
});

test('バス停を通る路線：そこから先の区間、終点は含めない', async () => {
  const kyoto = (await get(`/api/groups/${await groupId('京都駅前')}/lines`)).body;
  assert.deepEqual(kyoto.routes.map((r) => r[0]).sort(), ['50', '9']);
  const shijo = (await get(`/api/groups/${await groupId('四条堀川')}/lines`)).body;
  assert.deepEqual(shijo.routes.map((r) => r[0]), ['50']); // 9系統はここが終点
  const l = shijo.lines[0].line; // 四条堀川 → 四条烏丸
  assert.deepEqual(l[0], [35.0033, 135.7525]);
  assert.deepEqual(l[l.length - 1], [35.0036, 135.7594]);
});

test('経路：両方を順に通る系統だけ、到着は走行中なら時刻表、始発前は目安', async () => {
  const from = await groupId('京都駅前');
  const to = await groupId('七条堀川');
  const { body } = await get(`/api/plan?from=${from}&to=${to}&at=2026-12-04T07:55`);
  assert.deepEqual(body.routes.map((r) => r[0]), ['9']);
  // 始発前の便の到着は、このパターンの全便の所要時間の中央値（5分・5分・8分42秒・10分 → 8分42秒）による目安
  assert.deepEqual(body.departures.map((d) => [d.route, d.time, d.arrive, d.arriveApprox, d.stops]),
    [['9', '08:00', '08:08', true, 1], ['9', '08:30', '08:38', true, 1]]);
  // 走行中の便（08:00 発）は時刻表どおりの到着になる
  const later = (await get(`/api/plan?from=${from}&to=${await groupId('四条堀川')}&at=2026-12-04T08:00`)).body;
  assert.ok(later.routes.length === 2);
  const run = later.departures.find((d) => d.status === 'running' && d.route === '9');
  assert.equal(run.arrive, '08:15');
  assert.equal(run.arriveApprox, false);
});

test('経路：逆向き・未指定・同じバス停', async () => {
  const a = await groupId('京都駅前');
  const b = await groupId('七条堀川');
  const rev = (await get(`/api/plan?from=${b}&to=${a}&at=2026-12-04T07:55`)).body;
  assert.equal(rev.routes.length, 0);
  assert.equal(rev.departures.length, 0);
  assert.equal((await get(`/api/plan?to=${a}&at=2026-12-04T07:55`)).status, 404);
  assert.equal((await get(`/api/plan?from=${a}&to=${a}&at=2026-12-04T07:55`)).status, 400);
});

test('バス停の系統と行き先の一覧（経由地つき、終点で終わる系統は除く）', async () => {
  const kyoto = (await get(`/api/groups/${await groupId('京都駅前')}/lines`)).body;
  assert.deepEqual(kyoto.dests.map((d) => [d.route, d.headsign]), [['9', '四条堀川'], ['50', '四条烏丸']]);
  assert.deepEqual(kyoto.dests[0].via, ['七条堀川']);
  const shijo = (await get(`/api/groups/${await groupId('四条堀川')}/lines`)).body;
  assert.deepEqual(shijo.dests.map((d) => d.route), ['50']);
});

test('近くのバス停：近い順・800m 以内・5 件まで・徒歩の目安', async () => {
  const { body } = await get('/api/nearby?lat=34.9860&lon=135.7590');
  assert.equal(body.results[0].name, '京都駅前');
  assert.ok(body.results[0].meters < 50);
  assert.ok(body.results.every((r) => r.meters <= 800));
  assert.ok(body.results.length <= 5);
  assert.equal((await get('/api/nearby?lat=35.5&lon=135.0')).body.results.length, 0);
  assert.equal((await get('/api/nearby')).status, 400);
});

test('検索結果に、そのバス停から乗れる系統番号を付ける（同名のバス停を見分けるため）', async () => {
  const { body } = await get(`/api/search?q=${encodeURIComponent('京都駅前')}`);
  const routes = body.results.map((r) => r.routes);
  assert.deepEqual(routes.sort((a, b) => b.length - a.length), [['9', '50'], []]);
  // 終点として着くだけの系統は含めない
  const shijo = (await get(`/api/search?q=${encodeURIComponent('四条堀川')}`)).body.results[0];
  assert.ok(!shijo.routes.includes('9'));
});

test('about はデータの版を返す（お気に入りの引き直しに使う）', async () => {
  const { body } = await get('/api/about');
  assert.equal(body.data, 'v1');
});

test('今日の分のデータが無ければ、空ではなく 503 で知らせる', async () => {
  const res = await worker.fetch(new Request('https://x/api/vehicles?at=2026-12-20T08:03'), env);
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /更新が止まっている/);
});

test('時刻で変わる応答は CDN だけで短く覚える', async () => {
  const res = await worker.fetch(new Request('https://x/api/vehicles?at=2026-12-04T08:03'), env);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=0, s-maxage=30');
});

test('refresh は合言葉が合うときだけ再デプロイを始める', async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (u) => { calls.push(u); return new Response('{}'); };
  try {
    const e = { ...env, CRON_SECRET: 's', DEPLOY_HOOK_URL: 'https://hook.example/x' };
    const call = (h, en = e) => worker.fetch(new Request('https://x/api/refresh', { headers: h }), en);
    assert.equal((await call({})).status, 401);
    assert.equal((await call({ authorization: 'Bearer undefined' }, { ...env })).status, 401);
    assert.equal(calls.length, 0);
    const ok = await call({ authorization: 'Bearer s' });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.deepEqual(calls, ['https://hook.example/x']);
  } finally { globalThis.fetch = orig; }
});
