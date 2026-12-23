import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function loadFixture(name = 'mini') {
  const dir = fileURLToPath(new URL(`./fixtures/${name}/`, import.meta.url));
  const files = {};
  for (const f of readdirSync(dir)) files[f] = readFileSync(dir + f, 'utf8');
  return files;
}

// API 用の簡易なデータ置き場と環境
export function fakeEnv(entries, extra = {}) {
  const store = new Map(entries.map((e) => [e.key, e.value]));
  return {
    store,
    DATA: {
      async get(key) {
        const v = store.get(key);
        if (v == null) return null;
        return JSON.parse(v);
      },
    },
    ALLOW_TIME_OVERRIDE: '1',
    ...extra,
  };
}
