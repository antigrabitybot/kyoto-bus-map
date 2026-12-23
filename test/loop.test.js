// 実データにある形：折り返し系統（同じバス停を往復で 2 回通る）、途中で変わる行き先表示、降車専用・乗車専用
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeKvEntries } from '../scripts/lib/kv-entries.js';
import { routeLabel } from '../scripts/lib/build.js';
import { fakeEnv } from './helpers.js';

globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const { default: worker } = await import('../src/worker.js');

// 12 系統：大学 → 四条 → 三条（折り返し）→ 四条 → 大学
const times = ['08:00', '08:10', '08:20', '08:30', '08:40'];
const stopsOf = ['U', 'A1', 'B', 'A2', 'U2'];
const signs = ['四条河原町・三条京阪', '三条京阪', '金閣寺・立命館大学', '立命館大学', ''];
const row = (trip, i, t) => `${trip},${t}:00,${t}:00,${stopsOf[i]},${i},${signs[i]},${i === 4 ? 1 : 0},${i === 0 ? 1 : 0}`;
const files = {
  'stops.txt': `stop_id,stop_name,stop_desc,stop_lat,stop_lon
U,立命館大学前,立命館大学前(おりば(東行)),35.03,135.72
U2,立命館大学前,立命館大学前(おりば),35.0301,135.72
A1,四条堀川,四条堀川(東行),35.003,135.752
A2,四条堀川,四条堀川(西行),35.0031,135.752
B,三条京阪前,,35.009,135.772`,
  'routes.txt': 'route_id,route_short_name,route_color,route_text_color\nR,市バス１２,5887C6,FFFFFF',
  'trips.txt': `route_id,service_id,trip_id,trip_headsign\n${[0, 1, 2, 3].map((k) => `R,WD,T${k},四条河原町・三条京阪`).join('\n')}`,
  'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type\n${
    [0, 1, 2, 3].flatMap((k) => times.map((t, i) => row(`T${k}`, i, `${t.slice(0, 3)}${String(Number(t.slice(3)) + k).padStart(2, '0')}`))).join('\n')}`,
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nWD,1,1,1,1,1,0,0,20260101,20271231',
};
const { entries } = makeKvEntries(files, { version: 'v1', dates: ['20261204'], includeStatic: true });
entries.push({ key: 'meta', value: JSON.stringify({ version: 'v1', feedDate: 'x', dates: ['20261204'], updatedAt: 'x' }) });
const env = fakeEnv(entries);
const get = async (path) => (await worker.fetch(new Request(`https://x${path}`), env, { waitUntil() {} })).json();
const gid = async (n) => (await get(`/api/search?q=${encodeURIComponent(n)}`)).results[0].group;

test('系統名は「市バス」と全角を外す', () => {
  assert.deepEqual(['市バス２０５', '市バス快速５', '市バス', '観光特急ＥＸ１００'].map(routeLabel), ['205', '快速5', '臨時', '観光特急EX100']);
});

test('折り返し系統：同じバス停の往路と復路で、それぞれの行き先を出す', async () => {
  const g = await gid('四条堀川');
  const lines = await get(`/api/groups/${g}/lines`);
  assert.deepEqual(lines.dests.map((d) => d.headsign).sort(), ['三条京阪', '立命館大学'].sort());
  const { arrivals } = await get(`/api/groups/${g}/arrivals?at=2026-12-04T08:05`);
  assert.deepEqual([...new Set(arrivals.map((a) => `${a.headsign}/${a.platform}`))], ['三条京阪/東行', '立命館大学/西行']);
  // 系統と行き先ごとに 3 本まで（4 便あっても、先に来る行き先だけで埋まらない）
  assert.equal(arrivals.length, 6);
});

test('車両の行き先は、走っている位置の表示になる', async () => {
  const at = async (t) => (await get(`/api/vehicles?at=2026-12-04T${t}`)).vehicles[0][6];
  assert.equal(await at('08:05'), '四条河原町・三条京阪');
  assert.equal(await at('08:25'), '金閣寺・立命館大学');
});

test('折り返し系統の経路：遠回りになる往路は出さない', async () => {
  const [a, u, b] = [await gid('四条堀川'), await gid('立命館大学前'), await gid('三条京阪前')];
  const back = await get(`/api/plan?from=${a}&to=${u}&at=2026-12-04T08:05`);
  assert.ok(back.departures.length && back.departures.every((d) => d.headsign === '立命館大学' && d.rideMin === 10));
  const go = await get(`/api/plan?from=${a}&to=${b}&at=2026-12-04T08:05`);
  assert.ok(go.departures.length && go.departures.every((d) => d.headsign === '三条京阪'));
});
