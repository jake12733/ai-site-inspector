// 수집 결과(raw)를 사람이 읽을 수 있는 "발견 사항" 목록으로 정리 (AI 없이도 동작하는 규칙 기반)
const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

export function buildFindings(raw) {
  const F = [];
  const add = (f) => F.push({ id: `F${String(F.length + 1).padStart(2, '0')}`, ...f });

  for (const p of raw.pages) {
    const where = shortUrl(p.url);
    if (p.events.some((e) => e.kind === 'navigation-error')) {
      add({ severity: 'critical', category: '접속', title: '페이지가 열리지 않음', where, evidence: p.events.filter((e) => e.kind === 'navigation-error').map((e) => e.text) });
      continue;
    }
    if (p.status && p.status >= 400) add({ severity: 'critical', category: '접속', title: `페이지 응답 오류 (HTTP ${p.status})`, where, evidence: [`${p.url} → ${p.status}`] });

    const ex = uniq(p.events.filter((e) => e.kind === 'js-exception').map((e) => e.text));
    if (ex.length) add({ severity: 'high', category: '자바스크립트 오류', title: `페이지 로드 중 자바스크립트 예외 ${ex.length}건`, where, evidence: ex.slice(0, 6), stack: p.events.find((e) => e.kind === 'js-exception')?.stack });

    const ce = uniq(p.events.filter((e) => e.kind === 'console-error').map((e) => `${e.text}${e.where ? `  (${e.where})` : ''}`));
    if (ce.length) add({ severity: 'medium', category: '콘솔 오류', title: `콘솔 오류 ${ce.length}건`, where, evidence: ce.slice(0, 8) });

    const http = uniq(p.events.filter((e) => e.kind === 'http-error' || e.kind === 'request-failed').map((e) => e.text));
    if (http.length) {
      const critical = p.events.some((e) => (e.kind === 'http-error' || e.kind === 'request-failed') && ['script', 'stylesheet', 'document', 'fetch', 'xhr'].includes(e.resource));
      add({ severity: critical ? 'high' : 'medium', category: '리소스·API', title: `불러오지 못한 파일/요청 ${http.length}건`, where, evidence: http.slice(0, 10) });
    }

    const clickFails = p.clicks.filter((c) => c.clickError);
    if (clickFails.length) add({ severity: 'high', category: '버튼 동작', title: `눌리지 않는 버튼/링크 ${clickFails.length}개`, where, evidence: clickFails.slice(0, 10).map((c) => `"${c.label || c.selector}" → ${c.clickError}  [${c.selector}]`) });

    const clickErr = p.clicks.filter((c) => c.newErrors?.length);
    if (clickErr.length) add({ severity: 'high', category: '버튼 동작', title: `누르면 오류가 나는 버튼 ${clickErr.length}개`, where, evidence: clickErr.slice(0, 8).map((c) => `"${c.label || c.selector}" 클릭 → ${c.newErrors.map((e) => e.text).join(' / ').slice(0, 300)}`) });

    const dead = p.clicks.filter((c) => c.noResponse && !['checkbox', 'radio'].includes(c.type) && c.tag !== 'select' && c.tag !== 'label');
    if (dead.length) add({ severity: 'medium', category: '버튼 동작', title: `눌러도 아무 반응이 없는 요소 ${dead.length}개`, where, evidence: dead.slice(0, 12).map((c) => `"${c.label || '(이름 없음)'}"  [${c.selector}]${c.href ? ' → ' + c.href : ''}`), note: '화면 변화·이동·요청·팝업이 전혀 없었던 요소입니다. 아직 기능이 연결되지 않았거나 이벤트가 끊긴 경우가 많아요.' });

    const s = p.staticChecks || {};
    if (s.brokenImgs?.length) add({ severity: 'medium', category: '이미지', title: `깨진 이미지 ${s.brokenImgs.length}개`, where, evidence: s.brokenImgs });
    if (s.mixedContent?.length) add({ severity: 'medium', category: '보안', title: 'HTTPS 페이지에서 HTTP 리소스 사용 (혼합 콘텐츠)', where, evidence: s.mixedContent });
    if (s.dupIds?.length) add({ severity: 'low', category: '코드 품질', title: `중복된 id ${s.dupIds.length}개`, where, evidence: s.dupIds });
    if (s.buttonsNoName?.length) add({ severity: 'low', category: '접근성', title: `이름(텍스트/aria-label)이 없는 버튼·링크 ${s.buttonsNoName.length}개`, where, evidence: s.buttonsNoName });
    if (s.inputsNoLabel?.length) add({ severity: 'low', category: '접근성', title: `라벨이 없는 입력칸 ${s.inputsNoLabel.length}개`, where, evidence: s.inputsNoLabel });
    if (s.imgsNoAlt?.length) add({ severity: 'low', category: '접근성', title: `alt(대체 텍스트)가 없는 이미지 ${s.imgsNoAlt.length}개`, where, evidence: s.imgsNoAlt.slice(0, 8) });
    if (s.emptyLinks?.length) add({ severity: 'low', category: '버튼 동작', title: `주소가 비어 있는 링크(href="#" 등) ${s.emptyLinks.length}개`, where, evidence: s.emptyLinks });
    const seo = [];
    if (!s.title) seo.push('<title> 없음');
    if (!s.metaDescription) seo.push('meta description 없음');
    if (!s.lang) seo.push('<html lang> 없음');
    if (!s.viewportMeta) seo.push('meta viewport 없음 (모바일 확대 문제)');
    if (s.h1Count === 0) seo.push('h1 제목 없음');
    if (s.h1Count > 1) seo.push(`h1이 ${s.h1Count}개`);
    if (seo.length) add({ severity: s.viewportMeta === false ? 'medium' : 'low', category: 'SEO·기본 설정', title: '검색·기본 메타 정보 부족', where, evidence: seo });
    if (p.loadMs && p.loadMs > 6000) add({ severity: 'medium', category: '성능', title: `페이지 로딩이 느림 (${(p.loadMs / 1000).toFixed(1)}초)`, where, evidence: [`DOM 요소 ${s.domNodes || '?'}개`] });
  }

  if (raw.brokenLinks?.length) add({ severity: 'medium', category: '링크', title: `깨진 링크 ${raw.brokenLinks.length}개`, where: '사이트 전체', evidence: raw.brokenLinks.slice(0, 15).map((b) => `${b.status} ${b.href}  (출처: ${shortUrl(b.from)}${b.text ? `, "${b.text}"` : ''})`) });

  const m = raw.mobile;
  if (m && !m.error) {
    if (m.horizontalOverflow) add({ severity: 'medium', category: '모바일', title: `모바일에서 화면이 옆으로 넘침 (문서 폭 ${m.documentWidth}px > 화면 ${m.viewportWidth}px)`, where: shortUrl(raw.startUrl), evidence: m.overflowElements });
    if (m.smallTapTargets > 5) add({ severity: 'low', category: '모바일', title: `손가락으로 누르기 작은 버튼 ${m.smallTapTargets}개 (32px 미만)`, where: shortUrl(raw.startUrl), evidence: [] });
    if (m.errors?.length) add({ severity: 'high', category: '모바일', title: `모바일에서만 나는 자바스크립트 오류 ${m.errors.length}건`, where: shortUrl(raw.startUrl), evidence: uniq(m.errors).slice(0, 6) });
  }

  F.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]);
  F.forEach((f, i) => { f.id = `F${String(i + 1).padStart(2, '0')}`; });
  return F;
}

// AI 없이 쓰는 기본 해결책·프롬프트 템플릿
const TEMPLATES = {
  '자바스크립트 오류': ['오류 메시지에 나온 파일과 줄을 열어 원인(정의 안 된 변수, null 접근, 잘못된 함수 호출 인자 등)을 찾는다', '해당 코드에 null/undefined 방어 처리를 넣고, 함수 시그니처와 호출부가 일치하는지 확인한다', '수정 후 개발자도구 콘솔에 빨간 오류가 0개인지 확인한다'],
  '콘솔 오류': ['콘솔 오류 문구별로 원인 파일을 찾는다', '없는 파일 참조·잘못된 경로·권한 오류를 바로잡는다'],
  '리소스·API': ['404 파일은 실제 경로·파일명(대소문자 포함)을 확인해 고친다', 'API 4xx/5xx는 요청 주소·인증·CORS 설정을 확인한다', '외부 CDN이 막혔다면 로컬 사본으로 교체한다'],
  '버튼 동작': ['반응 없는 버튼에 클릭 이벤트가 실제로 연결돼 있는지 확인한다', '다른 요소(투명 레이어, 고정 헤더, z-index)가 버튼을 가리는지 확인한다', '아직 미구현이면 버튼을 숨기거나 "준비 중" 안내를 띄운다'],
  '이미지': ['이미지 경로·파일 존재 여부를 확인하고 교체한다'],
  '링크': ['깨진 링크의 주소를 올바른 페이지로 바꾸거나 링크를 제거한다'],
  '모바일': ['넘치는 요소에 max-width:100%, flex-wrap, overflow-wrap:anywhere를 적용한다', '고정 폭(px) 대신 %, clamp(), 미디어쿼리를 사용한다'],
  '접근성': ['아이콘 버튼에 aria-label을, 입력칸에 <label>을, 이미지에 alt를 추가한다'],
  'SEO·기본 설정': ['<head>에 title, meta description, meta viewport, <html lang="ko">를 넣는다'],
  '보안': ['http:// 리소스를 https://로 바꾼다'],
  '성능': ['큰 이미지를 압축(webp)하고 lazy-loading을 적용한다', '사용하지 않는 스크립트를 지연 로드한다'],
  '코드 품질': ['중복 id를 고유한 값으로 바꾼다'],
  '접속': ['서버/배포 상태와 주소를 확인한다'],
};

export function fallbackAnalysis(raw, findings) {
  const issues = findings.map((f) => {
    const sol = TEMPLATES[f.category] || ['원인을 확인하고 수정한다'];
    return {
      id: f.id, title: f.title, severity: f.severity, category: f.category, where: f.where,
      evidence: f.evidence, cause: f.note || '자동 점검 결과입니다. (AI 분석을 켜면 원인을 코드 단위로 짚어드려요)',
      solutions: sol,
      prompt: [
        `다음 웹사이트 문제를 고쳐줘. 요청한 부분 외에는 건드리지 마.`,
        `- 사이트: ${raw.startUrl}`,
        `- 위치: ${f.where}`,
        `- 문제: ${f.title}`,
        f.evidence?.length ? `- 근거:\n${f.evidence.slice(0, 8).map((e) => `  · ${e}`).join('\n')}` : '',
        `- 해야 할 일:\n${sol.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`,
        `- 끝나면: 수정한 파일·줄을 알려주고, 같은 동작을 다시 해서 문제가 사라졌는지 확인해줘.`,
      ].filter(Boolean).join('\n'),
    };
  });
  const score = Math.max(0, 100 - findings.reduce((a, f) => a + ({ critical: 25, high: 10, medium: 4, low: 1 }[f.severity] || 0), 0));
  return {
    mode: 'rules',
    summary: findings.length ? `자동 점검에서 ${findings.length}개 항목을 찾았어요. (치명 ${count(findings, 'critical')} · 높음 ${count(findings, 'high')} · 보통 ${count(findings, 'medium')} · 낮음 ${count(findings, 'low')})` : '자동 점검에서는 눈에 띄는 문제가 없었어요.',
    score,
    issues,
    master_prompt: issues.length ? `아래 웹사이트(${raw.startUrl})에서 발견된 문제들을 우선순위대로 고쳐줘. 요청한 것 외에는 바꾸지 말고, 하나 끝날 때마다 수정 파일과 확인 결과를 알려줘.\n\n${issues.map((x, i) => `${i + 1}. [${x.severity}] ${x.title} (${x.where})\n   해결: ${x.solutions.join(' / ')}`).join('\n')}` : '',
    code_review: [],
  };
}

export function count(arr, sev) { return arr.filter((x) => x.severity === sev).length; }
export function shortUrl(u) { try { const x = new URL(u); return (x.pathname + x.search) || '/'; } catch { return u || ''; } }
function uniq(a) { return [...new Set(a)]; }
