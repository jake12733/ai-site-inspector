// 보고서 HTML 생성 (한 파일, 오프라인에서도 열림)
const SEV = {
  critical: { label: '치명', color: '#e5484d' },
  high: { label: '높음', color: '#f76b15' },
  medium: { label: '보통', color: '#e2a336' },
  low: { label: '낮음', color: '#3e9b73' },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderReport(raw, analysis, findings) {
  const issues = analysis.issues || [];
  const counts = Object.fromEntries(Object.keys(SEV).map((k) => [k, issues.filter((i) => i.severity === k).length]));
  const score = Number.isFinite(+analysis.score) ? Math.round(+analysis.score) : null;
  const scoreColor = score === null ? '#888' : score >= 85 ? '#3e9b73' : score >= 65 ? '#e2a336' : score >= 40 ? '#f76b15' : '#e5484d';
  const totalClicks = raw.pages.reduce((a, p) => a + p.clicks.length, 0);
  const modeLabel = analysis.mode === 'ai' ? `Claude AI 분석${analysis.model ? ` (${esc(analysis.model)})` : ''}` : analysis.mode === 'rules+review' ? '자동 점검 + AI 코드 리뷰' : '자동 점검 (AI 없이)';

  const issueCards = issues.map((x) => `
  <article class="issue" data-sev="${x.severity}">
    <header><span class="sev" style="--c:${SEV[x.severity]?.color}">${SEV[x.severity]?.label || x.severity}</span><span class="cat">${esc(x.category || '')}</span><span class="id">${esc(x.id)}</span></header>
    <h3>${esc(x.title)}</h3>
    ${x.where ? `<p class="where">📍 ${esc(x.where)}</p>` : ''}
    ${x.evidence?.length ? `<details ${x.severity === 'critical' || x.severity === 'high' ? 'open' : ''}><summary>근거 ${x.evidence.length}개</summary><ul class="ev">${x.evidence.map((e) => `<li><code>${esc(e)}</code></li>`).join('')}</ul></details>` : ''}
    ${x.cause ? `<div class="block"><b>원인</b><p>${esc(x.cause)}</p></div>` : ''}
    ${x.solutions?.length ? `<div class="block"><b>해결책</b><ol>${x.solutions.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></div>` : ''}
    ${x.prompt ? `<div class="prompt"><div class="ph"><b>🤖 AI에게 이렇게 명령하세요</b><button class="copy">복사</button></div><pre>${esc(x.prompt)}</pre></div>` : ''}
  </article>`).join('');

  const clickRows = raw.pages.flatMap((p) => p.clicks.map((c) => {
    const st = c.skipped ? ['건너뜀', '#888'] : c.clickError ? ['클릭 실패', SEV.high.color] : c.newErrors?.length ? ['오류 발생', SEV.high.color] : c.noResponse ? ['반응 없음', SEV.medium.color] : c.navigatedTo ? ['페이지 이동', '#5b8def'] : ['정상', SEV.low.color];
    const detail = c.skipped || c.clickError || (c.newErrors || []).map((e) => e.text).join(' / ') || c.navigatedTo || '';
    return `<tr><td>${esc(shortPath(p.url))}</td><td>${esc(c.label || '(이름 없음)')}<div class="sel">${esc(c.selector)}</div></td><td><span class="pill" style="--c:${st[1]}">${st[0]}</span></td><td class="det">${esc(detail)}${c.screenshot ? ` <a href="${esc(c.screenshot)}" target="_blank">📷</a>` : ''}</td></tr>`;
  })).join('');

  const codeReview = (analysis.code_review || []).map((c) => `<tr><td><span class="pill" style="--c:${SEV[normSev(c.severity)].color}">${SEV[normSev(c.severity)].label}</span></td><td><b>${esc(c.title)}</b><div class="sel">${esc(c.file)}${c.line_hint ? ' · ' + esc(c.line_hint) : ''}</div><p>${esc(c.explanation)}</p>${c.fix ? `<pre class="fix">${esc(c.fix)}</pre>` : ''}</td></tr>`).join('');

  const shots = [...raw.pages.filter((p) => p.screenshot).map((p) => ({ src: p.screenshot, cap: shortPath(p.url) })), ...(raw.mobile?.screenshot ? [{ src: raw.mobile.screenshot, cap: '모바일 390px' }] : [])];

  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>사이트 점검 보고서 · ${esc(raw.startUrl)}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css">
<style>
:root{--bg:#f4f2ee;--card:#fff;--ink:#16181d;--mute:#6b6f78;--line:#e4e1da;--acc:#4f46e5}
*{box-sizing:border-box;margin:0;padding:0}body{font-family:'Pretendard Variable',system-ui,sans-serif;background:var(--bg);color:var(--ink);line-height:1.6;-webkit-font-smoothing:antialiased}
.wrap{max-width:1080px;margin:0 auto;padding:40px 20px 80px}
.top{display:grid;grid-template-columns:auto 1fr;gap:28px;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:22px;padding:28px}
.score{width:132px;height:132px;border-radius:50%;display:grid;place-items:center;background:conic-gradient(${scoreColor} ${score ?? 0}%, #ece9e2 0);position:relative}
.score::after{content:"";position:absolute;inset:12px;background:#fff;border-radius:50%}
.score b{position:relative;z-index:1;font-size:38px;font-weight:800;color:${scoreColor}}.score small{position:absolute;bottom:30px;z-index:1;font-size:11px;color:var(--mute)}
h1{font-size:22px;letter-spacing:-.02em}h1 a{color:var(--acc);word-break:break-all}
.meta{color:var(--mute);font-size:13px;margin-top:4px}.sum{margin-top:12px;font-size:15px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}.chip{font-size:13px;padding:5px 12px;border-radius:99px;background:#f4f2ee;border:1px solid var(--line)}.chip i{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--c);margin-right:6px}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:16px}.stat{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px}.stat b{font-size:24px;display:block}.stat span{color:var(--mute);font-size:13px}
h2{font-size:19px;margin:42px 0 14px;letter-spacing:-.02em}
.master{background:#14161c;color:#eceae4;border-radius:20px;padding:22px}.master .ph{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}.master pre{white-space:pre-wrap;font:13.5px/1.65 ui-monospace,Menlo,Consolas,monospace;max-height:420px;overflow:auto}
.filters{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}.filters button{border:1px solid var(--line);background:#fff;border-radius:99px;padding:6px 14px;font:inherit;font-size:13px;cursor:pointer}.filters button.on{background:var(--ink);color:#fff;border-color:var(--ink)}
.issue{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px;margin-bottom:14px}
.issue header{display:flex;gap:8px;align-items:center;font-size:12px}.sev,.pill{display:inline-block;padding:2px 10px;border-radius:99px;font-weight:700;color:#fff;background:var(--c);font-size:12px;white-space:nowrap}
.cat{color:var(--mute)}.id{margin-left:auto;color:#aaa;font-family:ui-monospace,monospace}
.issue h3{font-size:17px;margin:8px 0 2px}.where{color:var(--mute);font-size:13px;word-break:break-all}
details{margin-top:10px}summary{cursor:pointer;font-size:13px;color:var(--mute)}.ev{margin:8px 0 0 18px}.ev li{margin:3px 0}code{font:12.5px ui-monospace,Menlo,Consolas,monospace;word-break:break-all;background:#f4f2ee;padding:1px 5px;border-radius:5px}
.block{margin-top:12px}.block b{font-size:13px;color:var(--acc)}.block p,.block ol{font-size:14.5px;margin-top:3px}.block ol{padding-left:20px}
.prompt{margin-top:14px;background:#f0efff;border:1px solid #dcd9ff;border-radius:14px;padding:14px}.ph{display:flex;justify-content:space-between;align-items:center;gap:10px}.ph b{font-size:13px}
.prompt pre{white-space:pre-wrap;font:13px/1.6 ui-monospace,Menlo,Consolas,monospace;margin-top:8px}
.copy{border:0;background:var(--acc);color:#fff;border-radius:99px;padding:6px 14px;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer}.copy.done{background:#3e9b73}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:14px;overflow:hidden;font-size:13.5px}th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{background:#faf9f6;font-size:12.5px;color:var(--mute)}
.sel{font:11.5px ui-monospace,monospace;color:#999;word-break:break-all;margin-top:2px}.det{color:var(--mute);word-break:break-all;max-width:380px}.fix{white-space:pre-wrap;background:#f4f2ee;border-radius:8px;padding:8px;font:12px ui-monospace,monospace;margin-top:6px}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}.shots figure{background:#fff;border:1px solid var(--line);border-radius:14px;overflow:hidden}.shots img{width:100%;display:block}.shots figcaption{font-size:12px;color:var(--mute);padding:8px 10px}
.good{background:#eaf6ef;border:1px solid #cde9d8;border-radius:16px;padding:16px 20px}.good li{margin-left:18px}
.empty{background:#fff;border:1px dashed var(--line);border-radius:16px;padding:30px;text-align:center;color:var(--mute)}
@media(max-width:720px){.top{grid-template-columns:1fr;justify-items:center;text-align:center}.stats{grid-template-columns:1fr 1fr}.chips{justify-content:center}}
</style></head><body><div class="wrap">
<section class="top">
  <div class="score"><b>${score ?? '-'}</b><small>/ 100</small></div>
  <div>
    <h1>사이트 점검 보고서 · <a href="${esc(raw.startUrl)}" target="_blank">${esc(raw.startUrl)}</a></h1>
    <p class="meta">${esc(new Date(raw.startedAt).toLocaleString('ko-KR'))} · ${modeLabel}</p>
    <p class="sum">${esc(analysis.summary || '')}</p>
    <div class="chips">${Object.entries(SEV).map(([k, v]) => `<span class="chip" style="--c:${v.color}"><i></i>${v.label} ${counts[k]}</span>`).join('')}</div>
  </div>
</section>
<div class="stats">
  <div class="stat"><b>${raw.pages.length}</b><span>방문한 페이지</span></div>
  <div class="stat"><b>${totalClicks}</b><span>눌러본 버튼·링크</span></div>
  <div class="stat"><b>${raw.sources.length}</b><span>읽은 코드 파일</span></div>
  <div class="stat"><b>${raw.brokenLinks.length}</b><span>깨진 링크</span></div>
</div>

${analysis.master_prompt ? `<h2>🧾 한 번에 맡기는 통합 프롬프트</h2><div class="master"><div class="ph"><b>아래 내용을 Claude Code·Cursor·안티그래비티에 그대로 붙여넣으세요</b><button class="copy">복사</button></div><pre>${esc(analysis.master_prompt)}</pre></div>` : ''}

<h2>🔎 발견한 문제 (${issues.length})</h2>
${issues.length ? `<div class="filters"><button class="on" data-f="all">전체</button>${Object.entries(SEV).map(([k, v]) => `<button data-f="${k}">${v.label} ${counts[k]}</button>`).join('')}</div>${issueCards}` : '<div class="empty">발견된 문제가 없어요 🎉</div>'}

${analysis.good_points?.length ? `<h2>👍 잘 된 점</h2><div class="good"><ul>${analysis.good_points.map((g) => `<li>${esc(g)}</li>`).join('')}</ul></div>` : ''}

${codeReview ? `<h2>📖 코드 리뷰 상세 (${analysis.code_review.length})</h2><table><thead><tr><th style="width:70px">중요도</th><th>내용</th></tr></thead><tbody>${codeReview}</tbody></table>` : ''}

<h2>🖱️ 버튼·링크 클릭 기록 (${totalClicks})</h2>
${clickRows ? `<table><thead><tr><th>페이지</th><th>요소</th><th>결과</th><th>상세</th></tr></thead><tbody>${clickRows}</tbody></table>` : '<div class="empty">눌러볼 요소가 없었어요</div>'}

${shots.length ? `<h2>📷 스크린샷</h2><div class="shots">${shots.map((s) => `<figure><a href="${esc(s.src)}" target="_blank"><img src="${esc(s.src)}" loading="lazy" alt=""></a><figcaption>${esc(s.cap)}</figcaption></figure>`).join('')}</div>` : ''}

<h2>📁 읽은 코드 파일 (${raw.sources.length})</h2>
<table><thead><tr><th>파일</th><th>종류</th><th>크기</th><th>비고</th></tr></thead><tbody>${raw.sources.map((s) => `<tr><td class="det">${esc(s.url)}</td><td>${s.type}</td><td>${(s.size / 1024).toFixed(1)}KB</td><td>${s.library ? '라이브러리(리뷰 제외)' : s.sameOrigin ? '사이트 코드' : '외부'}</td></tr>`).join('')}</tbody></table>
</div>
<script>
document.querySelectorAll('.copy').forEach(b=>b.onclick=async()=>{const pre=b.closest('.prompt,.master').querySelector('pre');try{await navigator.clipboard.writeText(pre.innerText)}catch(e){const t=document.createElement('textarea');t.value=pre.innerText;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove()}b.textContent='복사됨 ✓';b.classList.add('done');setTimeout(()=>{b.textContent='복사';b.classList.remove('done')},1600)});
document.querySelectorAll('.filters button').forEach(b=>b.onclick=()=>{document.querySelectorAll('.filters button').forEach(x=>x.classList.toggle('on',x===b));const f=b.dataset.f;document.querySelectorAll('.issue').forEach(i=>i.style.display=f==='all'||i.dataset.sev===f?'':'none')});
</script></body></html>`;
}

function normSev(s) { s = String(s || '').toLowerCase(); return SEV[s] ? s : 'medium'; }
function shortPath(u) { try { const x = new URL(u); return x.pathname + x.search || '/'; } catch { return u; } }
