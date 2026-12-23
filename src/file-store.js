// 加工済みデータ（data/kv/*.json.gz）を読む。関数にだけ同梱され、URL では公開されない。
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { fileName } from './layout.js';

export function fileStore(dir = join(process.cwd(), 'data', 'kv')) {
  return {
    async get(key) {
      let buf;
      try {
        buf = await readFile(join(dir, fileName(key)));
      } catch (e) {
        if (e.code === 'ENOENT') return null; // 走る便が無い区間は、ファイルを作っていない
        throw e;
      }
      return JSON.parse(gunzipSync(buf).toString('utf8'));
    },
  };
}
