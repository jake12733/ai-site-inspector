// 로컬 화면 서버: http://127.0.0.1:4777  (내 PC 안에서만 열림)
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { runInspection } from './src/inspect.js';
import { listModels, pickDefaultModel } from './src/analyzer.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4777;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml' };

let job = null; // { id, logs:[], done, result, error, clients:Set }

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((ok, bad) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { bad(e); } }); });
}
function push(ev) {
  if (!job) return;
  job.logs.push(ev);
  for (const c of job.clients) c.write(`data: ${JSON.stringify(ev)}\n\n`);
}

const server = http.createServer(async (req, res) => {
  try {
    // 외부(다른 사이트)에서 이 서버를 못 부르도록 Host 확인
    const host = (req.headers.host || '').split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) return send(res, 403, { error: 'forbidden' });
    const u = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      return send(res, 200, await fs.readFile(path.join(ROOT, 'public', 'index.html')), MIME['.html']);
    }

    if (req.method === 'POST' && u.pathname === '/api/models') {
      const { apiKey } = await readBody(req);
      if (!apiKey) return send(res, 400, { error: 'API 키를 넣어주세요' });
      try { const models = await listModels(apiKey); return send(res, 200, { models, default: pickDefaultModel(models) }); } catch (e) { return send(res, 400, { error: e.message }); }
    }

    if (req.method === 'POST' && u.pathname === '/api/run') {
      if (job && !job.done) return send(res, 409, { error: '이미 점검이 진행 중이에요. 끝난 뒤 다시 시도해 주세요.' });
      const b = await readBody(req);
      if (!b.url) return send(res, 400, { error: '사이트 주소를 넣어주세요' });
      job = { id: Date.now().toString(36), logs: [], done: false, clients: new Set() };
      const myJob = job;
      // API 키는 메모리에서만 사용하고 파일·로그에 남기지 않음
      runInspection({ url: b.url, apiKey: b.apiKey || '', model: b.model || '', maxPages: Math.min(+b.maxPages || 6, 30), maxClicks: Math.min(+b.maxClicks || 30, 150), headless: !b.showBrowser }, (m) => push({ type: 'log', text: String(m) }))
        .then((r) => { myJob.done = true; myJob.result = r; push({ type: 'done', report: `/${r.relDir}/report.html`, score: r.analysis.score, issues: r.analysis.issues.length, summary: r.analysis.summary }); })
        .catch((e) => { myJob.done = true; myJob.error = e.message; push({ type: 'error', text: e.message }); });
      return send(res, 200, { id: job.id });
    }

    if (req.method === 'GET' && u.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      if (!job) { res.write(`data: ${JSON.stringify({ type: 'idle' })}\n\n`); return; }
      for (const ev of job.logs) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      job.clients.add(res);
      req.on('close', () => job?.clients.delete(res));
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/reports') {
      const dir = path.join(ROOT, 'reports');
      const list = await fs.readdir(dir).catch(() => []);
      const items = [];
      for (const d of list.sort().reverse().slice(0, 30)) {
        try { await fs.access(path.join(dir, d, 'report.html')); items.push({ name: d, href: `/reports/${d}/report.html` }); } catch {}
      }
      return send(res, 200, { items });
    }

    if (req.method === 'GET' && u.pathname.startsWith('/reports/')) {
      const p = path.normalize(path.join(ROOT, decodeURIComponent(u.pathname)));
      if (!p.startsWith(path.join(ROOT, 'reports'))) return send(res, 403, 'forbidden', 'text/plain');
      try { return send(res, 200, await fs.readFile(p), MIME[path.extname(p)] || 'application/octet-stream'); } catch { return send(res, 404, 'not found', 'text/plain'); }
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`\n✅ AI 사이트 점검기 실행 중 → ${url}\n   (이 창을 닫으면 프로그램이 꺼져요)\n`);
  if (!process.env.NO_OPEN) {
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {});
  }
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.log(`이미 실행 중이에요 → http://127.0.0.1:${PORT} 을 브라우저에서 여세요.`);
  else console.error(e);
});
