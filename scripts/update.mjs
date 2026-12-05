#!/usr/bin/env node
// GTFS の ZIP を前処理して Workers KV を更新する。
//   node scripts/update.mjs --zip data/gtfs.zip [--local | --remote] [--days 2] [--dry-run]
// 書き込み回数（Free：1日1,000回）を抑えるため、
//  - 同じ版のデータで書き込み済みの日付は書かない
//  - 空の区間は書かない
// meta キーは最後に書き換える（途中で失敗しても、表示中の版は壊れない）。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { unzipSync, strFromU8 } from 'fflate';
import { makeKvEntries } from './lib/kv-entries.js';
import { addDays, todayJst } from './lib/calendar.js';
import { keys, PATTERN_SHARDS, DATA_FORMAT } from '../src/layout.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const flag = (name) => args.includes(name);
const zipPath = opt('--zip', 'data/gtfs.zip');
const days = Number(opt('--days', '2'));
const where = flag('--remote') ? '--remote' : '--local';
const dryRun = flag('--dry-run');
const today = opt('--today', todayJst());
const MAX_WRITES = Number(opt('--max-writes', '900'));

function wrangler(...a) {
  return execFileSync('npx', ['wrangler', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function readMeta() {
  if (dryRun) return null;
  try {
    const out = wrangler('kv', 'key', 'get', keys.meta(), '--binding', 'DATA', where, '--text');
    return JSON.parse(out.trim());
  } catch {
    return null; // まだ無い
  }
}

async function bulkPut(entries, label) {
  await mkdir('out', { recursive: true });
  const CHUNK = 5000;
  for (let i = 0; i < entries.length; i += CHUNK) {
    const file = `out/${label}-${i / CHUNK}.json`;
    await writeFile(file, JSON.stringify(entries.slice(i, i + CHUNK)));
    if (!dryRun) wrangler('kv', 'bulk', 'put', file, '--binding', 'DATA', where);
  }
}

const zip = new Uint8Array(await readFile(zipPath));
const feedDate = (await readFile(`${zipPath}.date`, 'utf8').catch(() => 'local')).trim();
const version = `${feedDate}-${createHash('sha256').update(zip).digest('hex').slice(0, 8)}-f${DATA_FORMAT}`;
const unz = unzipSync(zip, { filter: (f) => f.name.endsWith('.txt') });
const files = {};
for (const [name, data] of Object.entries(unz)) files[name.split('/').pop()] = strFromU8(data);

const meta = readMeta();
const sameVersion = meta?.version === version;
const wanted = Array.from({ length: days }, (_, i) => addDays(today, i));
const have = new Set(sameVersion ? meta.dates : []);
const dates = wanted.filter((d) => !have.has(d));
const includeStatic = !sameVersion;

if (!dates.length && !includeStatic) {
  console.log(`更新不要: 版 ${version}、日付 ${wanted.join(',')} は書き込み済み`);
  process.exit(0);
}

const { entries, stats } = makeKvEntries(files, { version, dates, includeStatic });
console.log(JSON.stringify({ version, dates, includeStatic, writes: entries.length, stats }, null, 1));
if (entries.length > MAX_WRITES) {
  console.error(`書き込みが ${entries.length} 件で上限 ${MAX_WRITES} を超えるため中止します（--days を減らす）`);
  process.exit(1);
}

await bulkPut(entries, 'kv');

const keepDates = [...(sameVersion ? meta.dates : []), ...dates].filter((d) => d >= addDays(today, -1)).sort();
const newMeta = { version, feedDate, dates: [...new Set(keepDates)], updatedAt: new Date().toISOString() };
await bulkPut([{ key: keys.meta(), value: JSON.stringify(newMeta) }], 'meta');

// 古い版の静的キーを消す（日付キーは有効期限で消える）
if (meta?.version && !sameVersion && !dryRun) {
  const old = [keys.stops(meta.version), keys.routes(meta.version), ...Array.from({ length: PATTERN_SHARDS }, (_, i) => keys.patterns(meta.version, i))];
  await writeFile('out/delete.json', JSON.stringify(old));
  try { wrangler('kv', 'bulk', 'delete', 'out/delete.json', '--binding', 'DATA', where, '--force'); } catch (e) { console.warn('古いキーの削除に失敗（次回の更新には影響しない）', e.message); }
}
console.log(`完了: meta = ${JSON.stringify(newMeta)}`);
