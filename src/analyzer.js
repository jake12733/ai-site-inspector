// Claude API로 코드 리뷰 + 최종 진단(문제·원인·해결책·수정 프롬프트) 생성
import fs from 'node:fs/promises';
import path from 'node:path';
import { fallbackAnalysis, shortUrl } from './findings.js';

const API = 'https://api.anthropic.com/v1';
const VERSION = '2023-06-01';
const BATCH_CHARS = 70_000;     // 코드 리뷰 1회에 보내는 최대 글자 수
const MAX_REVIEW_BATCHES = 6;   // 비용 보호용 상한

export async function listModels(apiKey) {
  const r = await fetch(`${API}/models?limit=100`, { headers: { 'x-api-key': apiKey, 'anthropic-version': VERSION } });
  if (!r.ok) throw new Error(`모델 목록을 못 가져왔어요 (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return (j.data || []).map((m) => ({ id: m.id, name: m.display_name || m.id, created: m.created_at }));
}

export function pickDefaultModel(models) {
  const ids = models.map((m) => m.id);
  return ids.find((id) => /sonnet/i.test(id)) || ids.find((id) => /opus/i.test(id)) || ids[0];
}

async function callClaude({ apiKey, model, system, content, maxTokens = 8000, mock }) {
  if (mock) return mock(system, content);
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`${API}/messages`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': VERSION, 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] }),
    });
    if (r.status === 429 || r.status === 529 || r.status >= 500) {
      const wait = (Number(r.headers.get('retry-after')) || 2 ** attempt * 5) * 1000;
      await new Promise((res) => setTimeout(res, Math.min(wait, 60_000)));
      continue;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Claude API 오류 (HTTP ${r.status}): ${j?.error?.message || JSON.stringify(j).slice(0, 200)}`);
    return (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  }
  throw new Error('Claude API가 계속 바빠서(429/529) 응답을 못 받았어요. 잠시 후 다시 시도해 주세요.');
}

function extractJson(text) {
  const t = String(text || '').replace(/```json|```/g, '');
  const firstObj = t.indexOf('{');
  const firstArr = t.indexOf('[');
  const start = firstArr !== -1 && (firstObj === -1 || firstArr < firstObj) ? firstArr : firstObj;
  if (start === -1) throw new Error('JSON 없음');
  const open = t[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return JSON.parse(t.slice(start, i + 1)); }
  }
  throw new Error('JSON이 중간에 끊김');
}

async function askJson(opts, label, log) {
  let text = await callClaude(opts);
  try { return extractJson(text); } catch (e1) {
    log(`  ↻ ${label}: 응답 형식이 깨져서 다시 요청해요`);
    text = await callClaude({ ...opts, content: [...(Array.isArray(opts.content) ? opts.content : [{ type: 'text', text: opts.content }]), { type: 'text', text: '\n\n반드시 설명 없이 유효한 JSON만 출력해. 문자열 안의 따옴표와 줄바꿈은 이스케이프해.' }] });
    return extractJson(text);
  }
}

// ---------- 1단계: 코드 리뷰 ----------
const REVIEW_SYSTEM = `너는 15년차 시니어 프론트엔드/풀스택 코드 리뷰어다. 웹사이트의 실제 소스 파일을 한 줄씩 읽고 "실제로 사용자에게 문제가 되는" 버그를 찾는다.
찾을 것: 런타임 오류 가능성(null/undefined 접근, 정의 안 된 변수, 잘못된 함수 인자·시그니처 불일치, 비동기 처리 누락, 잘못된 셀렉터), 이벤트가 연결 안 된 버튼, 잘못된 경로/URL, 보안 문제(API 키·비밀번호 노출, XSS 위험 innerHTML, eval), 깨지는 레이아웃 CSS, 접근성 치명 문제, 심각한 성능 문제.
무시할 것: 취향 차이, 사소한 스타일, 근거 없는 추측.
출력은 오직 JSON 배열: [{"file":"파일 URL 또는 이름","line_hint":"관련 코드 한 줄 또는 함수명","title":"짧은 문제 제목(한국어)","severity":"critical|high|medium|low","category":"분류(한국어)","explanation":"왜 문제인지 2~3문장(한국어)","fix":"구체적 수정 방법(한국어, 가능하면 고친 코드 예시)"}]
문제가 없으면 [] 만 출력.`;

function makeBatches(sources) {
  const review = sources.filter((s) => !s.library && (s.sameOrigin || s.type === 'html') && s.text && s.text.trim().length > 40);
  // HTML → 사이트 JS → CSS 순서
  review.sort((a, b) => ({ html: 0, js: 1, css: 2 }[a.type] - { html: 0, js: 1, css: 2 }[b.type]));
  const batches = [];
  let cur = [], size = 0;
  for (const s of review) {
    const block = `\n\n===== 파일: ${s.url} (${s.type}, ${s.size}자) =====\n${s.text}`;
    if (size + block.length > BATCH_CHARS && cur.length) { batches.push(cur); cur = []; size = 0; }
    cur.push({ url: s.url, block: block.slice(0, BATCH_CHARS) });
    size += Math.min(block.length, BATCH_CHARS);
  }
  if (cur.length) batches.push(cur);
  return { batches: batches.slice(0, MAX_REVIEW_BATCHES), skipped: Math.max(0, batches.length - MAX_REVIEW_BATCHES), libs: sources.filter((s) => s.library).map((s) => s.url) };
}

// ---------- 2단계: 최종 진단 ----------
const FINAL_SYSTEM = `너는 웹사이트 QA 총괄이자 "AI 코딩 도구에게 일을 시키는 법"을 아는 테크 리드다.
입력: (1) 실제 브라우저로 페이지를 열고 버튼을 하나씩 눌러본 자동 점검 결과, (2) 소스 코드 리뷰 결과, (3) 화면 스크린샷.
할 일: 중복을 합치고, 근거가 있는 문제만 남겨 우선순위를 매긴 뒤, 각 문제마다 원인 → 해결책 → AI에게 그대로 붙여넣을 수정 프롬프트를 만든다.
규칙:
- 모든 문장은 한국어. 비개발자도 이해할 쉬운 말로, 단 파일명·코드는 정확히.
- severity: critical(사이트가 안 열리거나 핵심 기능 마비) / high(주요 버튼·기능 오류) / medium(일부 기능·모바일·리소스 문제) / low(접근성·SEO·품질).
- solutions: 실행 가능한 구체적 단계 2~4개.
- prompt: Claude Code·Cursor·안티그래비티 같은 AI 코딩 도구에 그대로 붙여넣을 명령문. 반드시 포함: 사이트 주소/파일명, 문제 현상과 근거(오류 문구), 고칠 위치, 단계별 작업, "요청 범위 밖은 수정하지 말 것", 완료 후 확인 방법(어떤 버튼을 눌러 무엇이 보여야 하는지).
- master_prompt: 모든 문제를 우선순위대로 한 번에 맡기는 통합 프롬프트.
- score: 0~100 (100=문제 없음).
출력은 오직 JSON 객체:
{"summary":"전체 상태 3~4문장","score":숫자,"issues":[{"id":"I01","title":"","severity":"","category":"","where":"페이지 경로 또는 파일","evidence":["근거1","근거2"],"cause":"원인 설명","solutions":["",""],"prompt":"AI에게 줄 명령문"}],"master_prompt":"통합 프롬프트","good_points":["잘 된 점 1~3개"]}`;

export async function analyze(raw, findings, { apiKey, model, outDir, mock } = {}, log = () => {}) {
  if (!apiKey && !mock) {
    log('ℹ️ API 키가 없어 AI 분석 없이 자동 점검 결과로 보고서를 만들어요.');
    return fallbackAnalysis(raw, findings);
  }

  // 1) 코드 리뷰
  const { batches, skipped, libs } = makeBatches(raw.sources);
  log(`🧠 Claude 코드 리뷰: ${batches.length}묶음${skipped ? ` (용량 상한으로 ${skipped}묶음 생략)` : ''}, 라이브러리 ${libs.length}개는 제외`);
  const codeReview = [];
  for (let i = 0; i < batches.length; i++) {
    const b = batches[i];
    log(`  📖 코드 읽는 중 ${i + 1}/${batches.length}: ${b.map((x) => shortName(x.url)).join(', ').slice(0, 160)}`);
    try {
      const arr = await askJson({ apiKey, model, mock, system: REVIEW_SYSTEM, maxTokens: 6000, content: `사이트: ${raw.startUrl}\n아래 소스 파일들을 리뷰해.${b.map((x) => x.block).join('')}` }, `코드 리뷰 ${i + 1}`, log);
      if (Array.isArray(arr)) codeReview.push(...arr);
      log(`    → 코드 문제 후보 ${Array.isArray(arr) ? arr.length : 0}개`);
    } catch (e) {
      log(`    ⚠️ 이 묶음 리뷰 실패: ${e.message}`);
    }
  }

  // 2) 최종 진단
  log('🧩 Claude 최종 진단 중 (문제 합치기 → 원인 → 해결책 → 수정 프롬프트)…');
  const evidence = {
    site: raw.startUrl,
    pages: raw.pages.map((p) => ({
      url: p.url, title: p.title, status: p.status, loadMs: p.loadMs,
      errors: p.events.filter((e) => e.kind !== 'console-warning').slice(0, 25).map((e) => `${e.kind}: ${e.text}`),
      clicks: p.clicks.map((c) => ({ label: c.label, selector: c.selector, result: c.skipped ? `건너뜀(${c.skipped})` : c.clickError ? `클릭 실패: ${c.clickError}` : c.newErrors?.length ? `오류: ${c.newErrors.map((e) => e.text).join(' / ')}` : c.noResponse ? '반응 없음' : c.navigatedTo ? `이동: ${c.navigatedTo}` : '정상' })).slice(0, 60),
      static: p.staticChecks,
    })),
    brokenLinks: raw.brokenLinks.slice(0, 30),
    mobile: raw.mobile,
    autoFindings: findings.map((f) => ({ id: f.id, severity: f.severity, category: f.category, title: f.title, where: f.where, evidence: (f.evidence || []).slice(0, 6) })),
    codeReview: codeReview.slice(0, 60),
    librariesSkipped: libs.slice(0, 20),
  };
  const content = [];
  for (const img of await loadShots(raw, outDir)) content.push(img);
  content.push({ type: 'text', text: `다음은 ${raw.startUrl} 점검 데이터다. 위 이미지는 데스크톱 첫 화면과 모바일 화면 스크린샷이다.\n\n${JSON.stringify(evidence).slice(0, 180_000)}` });

  let final;
  try {
    final = await askJson({ apiKey, model, mock, system: FINAL_SYSTEM, maxTokens: 16000, content }, '최종 진단', log);
  } catch (e) {
    log(`⚠️ 최종 진단 실패(${e.message}). 자동 점검 + 코드 리뷰 결과로 보고서를 만들어요.`);
    const fb = fallbackAnalysis(raw, findings);
    fb.code_review = codeReview;
    fb.mode = 'rules+review';
    return fb;
  }
  final.mode = 'ai';
  final.model = model;
  final.code_review = codeReview;
  final.issues = (final.issues || []).map((x, i) => ({ id: x.id || `I${String(i + 1).padStart(2, '0')}`, severity: normSev(x.severity), solutions: [], evidence: [], ...x, severity: normSev(x.severity) }));
  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  final.issues.sort((a, b) => order[a.severity] - order[b.severity]);
  log(`✔️ AI 진단 완료: 문제 ${final.issues.length}개, 점수 ${final.score}`);
  return final;
}

async function loadShots(raw, outDir) {
  if (!outDir) return [];
  const files = [raw.pages[0]?.screenshot, raw.mobile?.screenshot].filter(Boolean);
  const out = [];
  for (const f of files) {
    try {
      const b = await fs.readFile(path.join(outDir, f));
      if (b.length < 4_500_000) out.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.toString('base64') } });
    } catch {}
  }
  return out;
}

function normSev(s) { s = String(s || '').toLowerCase(); return ['critical', 'high', 'medium', 'low'].includes(s) ? s : 'medium'; }
function shortName(u) { try { const x = new URL(u); return x.pathname.split('/').pop() || x.hostname; } catch { return String(u).slice(-40); } }

// CI·데모용 가짜 Claude (실제 API를 부르지 않음)
export function mockClaude(system) {
  if (system === REVIEW_SYSTEM) return JSON.stringify([{ file: 'demo.js', line_hint: 'foo.bar()', title: '데모: null 접근 가능성', severity: 'medium', category: '자바스크립트', explanation: '데모 응답입니다.', fix: 'if (foo) foo.bar();' }]);
  return 'Here is the result:\n```json\n' + JSON.stringify({ summary: '데모 진단입니다. 실제 API를 부르지 않았어요.', score: 77, issues: [{ id: 'I01', title: '데모 문제 "따옴표" 테스트', severity: 'high', category: '버튼 동작', where: '/', evidence: ['데모 근거'], cause: '데모 원인', solutions: ['단계 1', '단계 2'], prompt: '데모 프롬프트\n줄바꿈 포함' }], master_prompt: '데모 통합 프롬프트', good_points: ['데모 장점'] }) + '\n```';
}
