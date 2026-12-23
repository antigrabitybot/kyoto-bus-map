// Vercel の関数の入口。/api/* はすべてここへ来る（vercel.json の rewrites）。
import app from '../src/api.js';
import { fileStore } from '../src/file-store.js';

const env = {
  DATA: fileStore(),
  CONTACT_URL: 'https://github.com/antigrabitybot/kyoto-bus-map/issues',
  CRON_SECRET: process.env.CRON_SECRET,
  DEPLOY_HOOK_URL: process.env.DEPLOY_HOOK_URL,
};

export default {
  fetch(request) {
    const url = new URL(request.url);
    const path = url.searchParams.get('__path');
    if (path != null) {
      url.searchParams.delete('__path');
      url.pathname = `/api/${path}`;
    }
    return app.fetch(new Request(url, { method: request.method, headers: request.headers }), env);
  },
};
