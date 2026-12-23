// 前処理と API で共有する、加工済みデータのキー設計と定数。
// データの形を変えたら上げる（版に含まれるので、ブラウザに残った古い形の応答を使わずに済む）
export const DATA_FORMAT = 5;
export const BUCKET_SEC = 600; // 10 分刻み
export const BUCKETS_PER_DAY = 86400 / BUCKET_SEC;
export const ARRIVAL_SHARDS = 4; // 到着予想の 1 時間分を停留所グループで分ける数
export const PATTERN_SHARDS = 16;

export const groupShard = (gi) => gi % ARRIVAL_SHARDS;
export const patternShard = (pi) => pi % PATTERN_SHARDS;

export const fileName = (key) => `${key.replaceAll(':', '_')}.json.gz`;

export const keys = {
  meta: () => 'meta',
  stops: (ver) => `s:${ver}`,
  routes: (ver) => `r:${ver}`,
  patterns: (ver, shard) => `p:${ver}:${shard}`,
  bucket: (ver, date, b) => `v:${ver}:${date}:${String(b).padStart(3, '0')}`,
  arrivals: (ver, date, hour, shard) => `a:${ver}:${date}:${String(hour).padStart(2, '0')}:${shard}`,
};
