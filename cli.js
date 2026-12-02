#!/usr/bin/env node
// 명령줄 사용: node cli.js <사이트주소> [--key sk-ant-...] [--model 모델ID] [--pages 6] [--clicks 30] [--show] [--no-ai] [--mock-ai]
import { runInspection } from './src/inspect.js';
import { listModels, pickDefaultModel } from './src/analyzer.js';

const args = process.argv.slice(2);
const get = (name, def) => { const i = args.indexOf(name); return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def; };
const has = (name) => args.includes(name);
const url = args.find((a) => !a.startsWith('--') && !['--key', '--model', '--pages', '--clicks'].includes(args[args.indexOf(a) - 1]));

if (!url || has('--help')) {
  console.log(`사용법: node cli.js <사이트주소> [옵션]
  --key <키>      Claude API 키 (또는 환경변수 ANTHROPIC_API_KEY)
  --model <ID>    Claude 모델 ID (생략하면 자동 선택)
  --pages <수>    방문할 최대 페이지 수 (기본 6)
  --clicks <수>   페이지당 눌러볼 최대 버튼 수 (기본 30)
  --show          브라우저 창을 보이게
  --no-ai         AI 없이 자동 점검만
  --mock-ai       실제 API 대신 가짜 응답(테스트용)`);
  process.exit(url ? 0 : 1);
}

const noAi = has('--no-ai');
const mock = has('--mock-ai');
const apiKey = noAi || mock ? '' : get('--key', process.env.ANTHROPIC_API_KEY || '');
let model = get('--model', process.env.CLAUDE_MODEL || '');

try {
  if (apiKey && !model) {
    const models = await listModels(apiKey);
    model = pickDefaultModel(models);
    console.log(`🤖 사용할 모델: ${model}`);
  }
  if (!apiKey && !noAi && !mock) console.log('ℹ️ API 키가 없어 AI 분석 없이 진행해요. (--key 또는 ANTHROPIC_API_KEY)');
  const r = await runInspection({ url, apiKey, model, mock, maxPages: +get('--pages', 6), maxClicks: +get('--clicks', 30), headless: !has('--show') }, (m) => console.log(m));
  const a = r.analysis;
  console.log(`\n===== 결과 =====\n점수: ${a.score}\n${a.summary}\n문제 ${a.issues.length}개:`);
  a.issues.slice(0, 20).forEach((x) => console.log(`  [${x.severity}] ${x.title} (${x.where || ''})`));
  console.log(`\n보고서: ${r.reportPath}`);
} catch (e) {
  console.error('❌ 실패:', e.message);
  process.exit(1);
}
