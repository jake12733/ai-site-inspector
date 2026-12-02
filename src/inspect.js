// 전체 흐름: 수집(crawl) → 정리(findings) → AI 분석(analyze) → 보고서 저장
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crawl } from './crawler.js';
import { buildFindings } from './findings.js';
import { analyze, mockClaude } from './analyzer.js';
import { renderReport } from './report.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function runInspection({ url, apiKey, model, maxPages = 6, maxClicks = 30, headless = true, mock = false }, log = console.log) {
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const u = new URL(url);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(ROOT, 'reports', `${u.hostname}-${stamp}`);
  await fs.mkdir(outDir, { recursive: true });

  log(`🚀 점검 시작: ${u.href}`);
  const raw = await crawl(u.href, { maxPages, maxClicksPerPage: maxClicks, headless, outDir }, log);
  const findings = buildFindings(raw);
  log(`📋 자동 점검 발견 사항 ${findings.length}개`);
  const analysis = await analyze(raw, findings, { apiKey, model, outDir, mock: mock ? mockClaude : null }, log);

  const html = renderReport(raw, analysis, findings);
  await fs.writeFile(path.join(outDir, 'report.html'), html, 'utf8');
  const safeRaw = { ...raw, sources: raw.sources.map(({ text, ...s }) => s) };
  await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify({ analysis, findings, raw: safeRaw }, null, 2), 'utf8');
  log(`📝 보고서 저장: ${path.join(outDir, 'report.html')}`);
  return { outDir, reportPath: path.join(outDir, 'report.html'), relDir: path.relative(ROOT, outDir).split(path.sep).join('/'), analysis, findings };
}
