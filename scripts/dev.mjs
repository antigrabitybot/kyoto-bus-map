#!/usr/bin/env node
// 手元で動かすための簡易サーバー（本番は Vercel）。?at=2026-12-24T08:03 で時刻を固定できる。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import app from '../src/api.js';
import { fileStore } from '../src/file-store.js';

const port = Number(process.env.PORT || 8790);
const env = { DATA: fileStore(), ALLOW_TIME_OVERRIDE: '1', CONTACT_URL: 'https://github.com/antigrabitybot/kyoto-bus-map/issues' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname.startsWith('/api/')) {
    const r = await app.fetch(new Request(url, { method: req.method }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(await r.text());
    return;
  }
  const path = normalize(url.pathname === '/' ? '/index.html' : url.pathname);
  try {
    const body = await readFile(join('public', path));
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not Found');
  }
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}`));
