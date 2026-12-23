#!/usr/bin/env node
// GTFS を取得・前処理して data/kv/*.json.gz を作る。Vercel のビルドで毎日動く（vercel.json の buildCommand）。
//   ODPT_TOKEN=... node scripts/build-data.mjs [--zip data/gtfs.zip] [--days 7]
// 途中で失敗したらビルドごと失敗し、公開中の版はそのまま残る。
// 数日ぶんを入れておき、更新が何日か失敗しても表示が止まらないようにする。
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { makeEntries } from './lib/entries.js';
import { addDays, todayJst } from './lib/calendar.js';
import { latestFeedDate, downloadGtfs } from './fetch-gtfs.mjs';
import { keys, fileName, DATA_FORMAT } from '../src/layout.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const OUT = 'data/kv';
const MAX_BYTES = 200e6; // 関数の上限は展開後 250MB
const days = Number(opt('--days', '7'));
const today = opt('--today', todayJst());
const zipPath = opt('--zip');

let zip;
let feedDate;
if (zipPath) {
  zip = new Uint8Array(await readFile(zipPath));
  feedDate = (await readFile(`${zipPath}.date`, 'utf8').catch(() => 'local')).trim();
} else {
  const token = process.env.ODPT_TOKEN?.trim();
  if (!token) { console.error('環境変数 ODPT_TOKEN がありません'); process.exit(1); }
  feedDate = await latestFeedDate(today);
  zip = await downloadGtfs(feedDate, token);
}

const files = {};
for (const [name, data] of Object.entries(unzipSync(zip, { filter: (f) => f.name.endsWith('.txt') }))) {
  files[name.split('/').pop()] = strFromU8(data);
}
const version = `${feedDate}-${createHash('sha256').update(zip).digest('hex').slice(0, 8)}-f${DATA_FORMAT}`;
const dates = Array.from({ length: days }, (_, i) => addDays(today, i));
const { entries, stats } = makeEntries(files, { version, dates, includeStatic: true });
if (!stats.days[today]?.keys) {
  console.error(`今日（${today}）走る便が 1 本もありません。データを確かめてください`);
  process.exit(1);
}
entries.push({ key: keys.meta(), value: JSON.stringify({ version, feedDate, dates, updatedAt: new Date().toISOString() }) });

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
let bytes = 0;
for (const { key, value } of entries) {
  const gz = gzipSync(value);
  bytes += gz.length;
  await writeFile(join(OUT, fileName(key)), gz);
}
console.log(JSON.stringify({ version, files: entries.length, bytes, stats }, null, 1));
if (bytes > MAX_BYTES) {
  console.error('データが大きすぎます（--days を減らす）');
  process.exit(1);
}
