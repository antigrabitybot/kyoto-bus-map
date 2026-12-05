#!/usr/bin/env node
// 最新の京都市バス GTFS を ODPT から取得する。
//   ODPT_TOKEN=... node scripts/fetch-gtfs.mjs [出力先.zip] [--date YYYYMMDD]
// トークンは環境変数からだけ読み、URL ごとログに出さない。
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const CATALOG = 'https://ckan.odpt.org/dataset/kyoto_municipal_transportation_kyoto_city_bus_gtfs';
const FILE = 'https://api.odpt.org/api/v4/files/odpt/KyotoMunicipalTransportation/Kyoto_City_Bus_GTFS.zip';

export async function latestFeedDate(today) {
  const res = await fetch(CATALOG, { headers: { 'user-agent': 'kyoto-bus-map-updater' } });
  if (!res.ok) throw new Error(`カタログの取得に失敗: HTTP ${res.status}`);
  const html = await res.text();
  const dates = [...html.matchAll(/(?:京都市営バス|Kyoto City Bus)-(\d{8})/g)].map((m) => m[1]);
  const usable = [...new Set(dates)].filter((d) => !today || d <= today).sort();
  if (!usable.length) throw new Error('カタログに GTFS の日付が見つかりません');
  return usable[usable.length - 1];
}

export async function downloadGtfs(date, token) {
  const url = `${FILE}?date=${date}&acl:consumerKey=${encodeURIComponent(token)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GTFS の取得に失敗: HTTP ${res.status}（date=${date}）`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('取得したファイルが ZIP ではありません');
  return buf;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const out = args.find((a) => !a.startsWith('--')) || 'data/gtfs.zip';
  const di = args.indexOf('--date');
  const token = process.env.ODPT_TOKEN;
  if (!token) { console.error('環境変数 ODPT_TOKEN がありません'); process.exit(1); }
  const { todayJst } = await import('./lib/calendar.js');
  const date = di >= 0 ? args[di + 1] : await latestFeedDate(todayJst());
  const buf = await downloadGtfs(date, token);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, buf);
  await writeFile(`${out}.date`, date);
  console.log(`取得: date=${date} ${buf.length} bytes → ${out}`);
}
