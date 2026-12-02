// 사이트를 실제 브라우저(Chromium)로 열어 코드 수집 + 버튼 클릭 테스트 + 오류 기록
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const DANGER = /(삭제|지우기|제거|탈퇴|로그아웃|결제|구매|주문|송금|이체|환불|초기화|리셋|해지|delete|remove|destroy|logout|log out|sign out|signout|pay|purchase|checkout|buy now|order|unsubscribe|reset|wipe|drop)/i;
const LIB_HINT = /(three(\.module)?(\.min)?\.js|jquery|react(-dom)?\.(production|development)|vue(\.runtime)?(\.global)?(\.prod)?\.js|angular|lodash|moment|chart(\.umd)?\.js|bootstrap|gsap|swiper|lenis|vendor|polyfill|chunk-vendors|framework-|webpack-runtime|gtag|googletagmanager|analytics|clarity|hotjar|fbevents|kakao|naver|recaptcha|cdn\.jsdelivr|unpkg\.com|cdnjs)/i;
const MAX_FILE_CHARS = 150_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + `\n/* …(${s.length - n}자 생략) */` : s || '');

export async function crawl(startUrl, opts = {}, log = () => {}) {
  const {
    maxPages = 6,
    maxClicksPerPage = 30,
    headless = true,
    outDir,
    navTimeout = 25_000,
  } = opts;

  const start = new URL(startUrl);
  const origin = start.origin;
  const result = {
    startUrl: start.href,
    origin,
    startedAt: new Date().toISOString(),
    pages: [],
    sources: [],          // {url, type, size, library, text}
    brokenLinks: [],
    popups: [],
    mobile: null,
    meta: {},
  };
  const sourceMap = new Map();
  const shotDir = outDir ? path.join(outDir, 'shots') : null;
  if (shotDir) await fs.mkdir(shotDir, { recursive: true });

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    ignoreHTTPSErrors: true,
    locale: 'ko-KR',
    userAgent: undefined,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);

  // 새 탭/팝업(target=_blank 등)은 기록만 하고 닫기 — 점검용 메인 탭은 절대 닫지 않음
  context.on('page', async (p) => {
    if (p === page) return;
    try {
      await p.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      result.popups.push({ url: p.url() });
      await p.close();
    } catch {}
  });

  // ---- 이벤트 수집 ----
  const events = [];       // 현재 페이지 기준 이벤트 로그
  let requestCount = 0;
  let dialogCount = 0;
  page.on('console', (m) => {
    const t = m.type();
    if (t === 'error' || t === 'warning') {
      const loc = m.location();
      events.push({ kind: t === 'error' ? 'console-error' : 'console-warning', text: clip(m.text(), 600), where: loc?.url ? `${loc.url}:${loc.lineNumber ?? ''}` : '' });
    }
  });
  page.on('pageerror', (e) => events.push({ kind: 'js-exception', text: clip(String(e?.message || e), 600), stack: clip(String(e?.stack || ''), 900) }));
  page.on('request', () => { requestCount++; });
  page.on('requestfailed', (r) => {
    const err = r.failure()?.errorText || 'failed';
    if (/ERR_ABORTED/.test(err) && r.resourceType() === 'media') return;
    events.push({ kind: 'request-failed', text: `${r.method()} ${r.url()} → ${err}`, url: r.url(), resource: r.resourceType() });
  });
  page.on('response', async (r) => {
    const st = r.status();
    const url = r.url();
    const type = r.request().resourceType();
    if (st >= 400) events.push({ kind: 'http-error', text: `${st} ${r.request().method()} ${url}`, url, status: st, resource: type });
    // 코드 수집: HTML/JS/CSS
    if (['document', 'script', 'stylesheet'].includes(type) && st < 400 && !sourceMap.has(url)) {
      try {
        const text = await r.text();
        const library = type === 'script' && (LIB_HINT.test(url) || looksMinified(text));
        sourceMap.set(url, { url, type: type === 'document' ? 'html' : type === 'script' ? 'js' : 'css', size: text.length, library, sameOrigin: safeOrigin(url) === origin, text: clip(text, MAX_FILE_CHARS) });
      } catch {}
    }
  });
  page.on('dialog', async (d) => {
    dialogCount++;
    events.push({ kind: 'dialog', text: `${d.type()}: ${clip(d.message(), 300)}` });
    try { await d.dismiss(); } catch {}
  });

  const visited = new Set();
  const queue = [start.href.split('#')[0]];
  let pageIndex = 0;

  while (queue.length && result.pages.length < maxPages) {
    const url = queue.shift();
    const key = normUrl(url);
    if (visited.has(key)) continue;
    visited.add(key);
    pageIndex++;
    log(`📄 [${pageIndex}/${maxPages}] 페이지 여는 중: ${url}`);

    events.length = 0;
    const pr = { url, title: '', status: null, loadMs: null, events: [], clicks: [], staticChecks: null, links: [], screenshot: null };
    const t0 = Date.now();
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeout });
      pr.status = resp ? resp.status() : null;
      await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 6_000 }).catch(() => {});
      await sleep(800);
    } catch (e) {
      pr.events.push({ kind: 'navigation-error', text: firstLine(e.message) });
      result.pages.push(pr);
      log(`  ⚠️ 페이지를 열지 못했어요: ${firstLine(e.message)}`);
      continue;
    }
    pr.loadMs = Date.now() - t0;
    pr.title = await page.title().catch(() => '');

    // 인라인 스크립트 수집
    try {
      const inline = await page.evaluate(() => [...document.querySelectorAll('script:not([src])')].map((s) => s.textContent || '').filter((t) => t.trim().length > 30));
      inline.forEach((t, i) => {
        const k = `${url}#inline-script-${i + 1}`;
        if (!sourceMap.has(k)) sourceMap.set(k, { url: k, type: 'js', size: t.length, library: false, sameOrigin: true, text: clip(t, MAX_FILE_CHARS) });
      });
    } catch {}

    // 정적 점검 (접근성·SEO·깨진 이미지 등)
    pr.staticChecks = await page.evaluate(staticChecksInPage).catch((e) => ({ error: firstLine(e.message) }));

    // 스크린샷
    if (shotDir) {
      const f = `page-${pageIndex}.jpg`;
      await page.screenshot({ path: path.join(shotDir, f), type: 'jpeg', quality: 60, fullPage: false }).catch(() => {});
      pr.screenshot = `shots/${f}`;
    }

    // 링크 수집
    const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 60) })).filter((l) => /^https?:/.test(l.href))).catch(() => []);
    pr.links = dedupe(links, (l) => l.href.split('#')[0]).slice(0, 200);
    for (const l of pr.links) {
      const u = l.href.split('#')[0];
      if (safeOrigin(u) === origin && !visited.has(normUrl(u)) && !queue.includes(u) && !/\.(pdf|zip|png|jpe?g|gif|webp|svg|mp4|mp3|glb|gltf)$/i.test(u)) queue.push(u);
    }

    // ---- 버튼 하나씩 눌러보기 ----
    const baseUrl = page.url();
    const candidates = await page.evaluate(collectClickables).catch(() => []);
    const testable = candidates.filter((c) => !c.external);
    log(`  🖱️ 눌러볼 요소 ${testable.length}개 발견 (최대 ${maxClicksPerPage}개 테스트)`);
    let n = 0;
    for (const c of testable) {
      if (n >= maxClicksPerPage) break;
      if (DANGER.test(c.label)) { pr.clicks.push({ ...c, skipped: '위험할 수 있는 동작(삭제·결제·로그아웃 등)이라 누르지 않음' }); continue; }
      n++;
      try {
        if (normUrl(page.url()) !== normUrl(baseUrl)) {
          await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: navTimeout });
          await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
          await sleep(400);
        }
      } catch {}
      const before = await stateHash(page);
      const evStart = events.length;
      const reqStart = requestCount;
      const dlgStart = dialogCount;
      let clickError = null;
      try {
        const loc = page.locator(c.selector).first();
        await loc.scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => {});
        await loc.click({ timeout: 3500 });
      } catch (e) {
        clickError = simplifyClickError(e.message);
      }
      await sleep(700);
      await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
      const after = await stateHash(page);
      const newEvents = events.slice(evStart).filter((x) => x.kind !== 'console-warning');
      const navigated = after.url && before.url && normUrl(after.url) !== normUrl(before.url) ? after.url : null;
      const reacted = navigated || before.hash !== after.hash || requestCount > reqStart || dialogCount > dlgStart || before.scroll !== after.scroll;
      const rec = { ...c, clickError, navigatedTo: navigated, newErrors: newEvents.slice(0, 6), noResponse: !clickError && !reacted };
      if (navigated && safeOrigin(navigated) === origin && !visited.has(normUrl(navigated)) && !queue.includes(navigated.split('#')[0])) queue.push(navigated.split('#')[0]);
      if (shotDir && (newEvents.length || clickError)) {
        const f = `click-${pageIndex}-${n}.jpg`;
        await page.screenshot({ path: path.join(shotDir, f), type: 'jpeg', quality: 55 }).catch(() => {});
        rec.screenshot = `shots/${f}`;
      }
      pr.clicks.push(rec);
      const mark = clickError ? '❌' : newEvents.length ? '⚠️' : rec.noResponse ? '…' : '✅';
      log(`    ${mark} "${c.label || c.selector}"${clickError ? ' – ' + clickError : newEvents.length ? ` – 오류 ${newEvents.length}개` : rec.noResponse ? ' – 반응 없음' : ''}`);
      await page.keyboard.press('Escape').catch(() => {});
    }
    pr.events = events.slice(0, 120);
    result.pages.push(pr);
  }

  // ---- 깨진 링크 검사 ----
  const allLinks = dedupe(result.pages.flatMap((p) => p.links.map((l) => ({ ...l, from: p.url }))), (l) => l.href.split('#')[0]).slice(0, 80);
  log(`🔗 링크 ${allLinks.length}개 상태 확인 중…`);
  await runPool(allLinks, 6, async (l) => {
    try {
      let r = await context.request.head(l.href, { timeout: 10_000, failOnStatusCode: false, maxRedirects: 5 });
      if (r.status() === 405 || r.status() === 403 || r.status() === 501) r = await context.request.get(l.href, { timeout: 12_000, failOnStatusCode: false, maxRedirects: 5 });
      const st = r.status();
      const external = safeOrigin(l.href) !== origin;
      // SNS 등 외부 사이트는 로봇 접근을 막아 401/403/429/999를 주는 경우가 많아 '깨진 링크'로 보지 않음
      if (st >= 400 && !(external && [400, 401, 403, 405, 429, 999].includes(st))) result.brokenLinks.push({ href: l.href, status: st, text: l.text, from: l.from });
    } catch (e) {
      const msg = firstLine(e.message);
      const external = safeOrigin(l.href) !== origin;
      // 외부 사이트는 주소가 없거나 접속 거부·인증서 오류일 때만 깨진 링크로 봄 (헤더 과다·시간 초과 등은 확인 불가로 처리)
      if (!external || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CERT|SSL|certificate/i.test(msg)) result.brokenLinks.push({ href: l.href, status: 'ERR', error: msg, text: l.text, from: l.from });
    }
  });

  // ---- 모바일 화면 점검 (첫 페이지) ----
  log('📱 모바일 화면(390px)에서 점검 중…');
  try {
    const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true, locale: 'ko-KR' });
    const mp = await mctx.newPage();
    const mErrors = [];
    mp.on('pageerror', (e) => mErrors.push(clip(String(e?.message || e), 300)));
    await mp.goto(start.href, { waitUntil: 'domcontentloaded', timeout: navTimeout });
    await mp.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
    await sleep(1000);
    result.mobile = await mp.evaluate(() => {
      const docW = document.documentElement.scrollWidth;
      const vw = window.innerWidth;
      const wide = [];
      document.querySelectorAll('body *').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > vw + 4 && wide.length < 8) {
          const cs = getComputedStyle(el);
          if (cs.position !== 'fixed' && cs.display !== 'none') wide.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''} (오른쪽 끝 ${Math.round(r.right)}px)`);
        }
      });
      const tiny = [...document.querySelectorAll('a,button,[role=button],input,select')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.width < 32 || r.height < 32); }).length;
      const smallText = [...document.querySelectorAll('p,li,span,a,td')].filter((el) => el.innerText && el.innerText.trim().length > 3 && parseFloat(getComputedStyle(el).fontSize) < 12).length;
      return { viewportWidth: vw, documentWidth: docW, horizontalOverflow: docW > vw + 4, overflowElements: wide, smallTapTargets: tiny, smallTextCount: smallText, hasViewportMeta: !!document.querySelector('meta[name=viewport]') };
    });
    result.mobile.errors = mErrors;
    if (shotDir) { await mp.screenshot({ path: path.join(shotDir, 'mobile.jpg'), type: 'jpeg', quality: 60 }).catch(() => {}); result.mobile.screenshot = 'shots/mobile.jpg'; }
    await mctx.close();
  } catch (e) {
    result.mobile = { error: firstLine(e.message) };
  }

  await browser.close();
  result.sources = [...sourceMap.values()];
  result.finishedAt = new Date().toISOString();
  log(`✔️ 수집 완료: 페이지 ${result.pages.length}개, 코드 파일 ${result.sources.length}개, 클릭 ${result.pages.reduce((a, p) => a + p.clicks.length, 0)}회`);
  return result;
}

// ---------- 페이지 안에서 실행되는 함수들 ----------
function collectClickables() {
  const sel = 'button, a[href], [role=button], [role=tab], [role=menuitem], [role=link], input[type=submit], input[type=button], input[type=checkbox], input[type=radio], summary, [onclick], label[for], select';
  const seen = new Set();
  const out = [];
  const cssPath = (el) => {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      let s = cur.tagName.toLowerCase();
      if (cur.id && document.querySelectorAll('#' + CSS.escape(cur.id)).length === 1) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      const p = cur.parentElement;
      if (p) {
        const same = [...p.children].filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) s += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(s);
      cur = p;
    }
    return parts.join(' > ');
  };
  // 화면에 실제로 보이는지 (숨겨진 모바일 메뉴·닫힌 팝업 안 버튼은 제외)
  const hiddenByAncestor = (el) => {
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return true;
      if (s.clipPath && /inset\([^)]*100%/.test(s.clipPath)) return true;
      if (a.hasAttribute('hidden') || a.getAttribute('aria-hidden') === 'true' || a.inert) return true;
      if (a.tagName === 'DIALOG' && !a.open) return true;
    }
    return false;
  };
  document.querySelectorAll(sel).forEach((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none' || el.disabled) return;
    if (cs.pointerEvents === 'none') return;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    if (hiddenByAncestor(el)) return;
    const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.querySelector('img')?.alt || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const href = el.tagName === 'A' ? el.href : null;
    const key = (href || '') + '|' + label + '|' + el.tagName;
    if (seen.has(key)) return;
    seen.add(key);
    let external = false;
    if (href) {
      try { external = new URL(href).origin !== location.origin; } catch { external = true; }
      if (/^(mailto|tel|javascript):/i.test(el.getAttribute('href') || '')) external = /^(mailto|tel):/i.test(el.getAttribute('href'));
    }
    out.push({ selector: cssPath(el), tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || el.getAttribute('role') || '', label, href, external, target: el.getAttribute('target') || '', noName: !label });
  });
  return out;
}

function staticChecksInPage() {
  const q = (s) => [...document.querySelectorAll(s)];
  const desc = (el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;
  const imgsNoAlt = q('img').filter((i) => !i.hasAttribute('alt')).map((i) => i.currentSrc || i.src).slice(0, 15);
  const brokenImgs = q('img').filter((i) => i.complete && i.naturalWidth === 0 && (i.currentSrc || i.src)).map((i) => i.currentSrc || i.src).slice(0, 15);
  const inputsNoLabel = q('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select').filter((el) => {
    if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.title) return false;
    if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) return false;
    if (el.closest('label')) return false;
    return true;
  }).map(desc).slice(0, 15);
  const buttonsNoName = q('button, [role=button], a[href]').filter((el) => !(el.innerText || '').trim() && !el.getAttribute('aria-label') && !el.title && !el.querySelector('img[alt]:not([alt=""]), svg title')).map(desc).slice(0, 15);
  const ids = {};
  q('[id]').forEach((el) => { ids[el.id] = (ids[el.id] || 0) + 1; });
  const dupIds = Object.entries(ids).filter(([, c]) => c > 1).map(([id, c]) => `${id} ×${c}`).slice(0, 15);
  const emptyLinks = q('a').filter((a) => { const h = a.getAttribute('href'); return h === null || h === '' || h === '#'; }).map(desc).slice(0, 15);
  const headings = q('h1,h2,h3,h4,h5,h6').map((h) => +h.tagName[1]);
  let skipped = 0;
  for (let i = 1; i < headings.length; i++) if (headings[i] - headings[i - 1] > 1) skipped++;
  const mixed = location.protocol === 'https:' ? q('[src^="http:"],[href^="http:"]').filter((e) => e.tagName !== 'A').map((e) => e.getAttribute('src') || e.getAttribute('href')).slice(0, 10) : [];
  return {
    title: document.title,
    lang: document.documentElement.getAttribute('lang') || '',
    metaDescription: !!document.querySelector('meta[name=description]'),
    viewportMeta: !!document.querySelector('meta[name=viewport]'),
    h1Count: q('h1').length,
    headingSkips: skipped,
    imgsNoAlt,
    brokenImgs,
    inputsNoLabel,
    buttonsNoName,
    dupIds,
    emptyLinks,
    mixedContent: mixed,
    domNodes: document.getElementsByTagName('*').length,
    formsCount: q('form').length,
  };
}

async function stateHash(page) {
  return page.evaluate(() => {
    const b = document.body;
    const open = document.querySelectorAll('dialog[open], [aria-expanded="true"], [aria-modal="true"]').length;
    return { url: location.href, scroll: Math.round(scrollY), hash: b ? `${b.innerHTML.length}:${b.innerText.length}:${document.getElementsByTagName('*').length}:${open}:${document.activeElement?.tagName}` : '' };
  }).catch(() => ({ url: '', scroll: 0, hash: Math.random().toString() }));
}

// ---------- 유틸 ----------
function looksMinified(text) {
  if (!text || text.length < 4000) return false;
  const lines = text.split('\n');
  const avg = text.length / lines.length;
  return avg > 400;
}
function safeOrigin(u) { try { return new URL(u).origin; } catch { return ''; } }
function normUrl(u) { try { const x = new URL(u); x.hash = ''; return x.href.replace(/\/$/, ''); } catch { return u; } }
function firstLine(s) { return String(s || '').split('\n')[0].slice(0, 300); }
function dedupe(arr, keyFn) { const s = new Set(); return arr.filter((x) => { const k = keyFn(x); if (s.has(k)) return false; s.add(k); return true; }); }
function simplifyClickError(msg) {
  const m = String(msg || '');
  if (/intercepts pointer events/.test(m)) return '다른 요소가 버튼을 가리고 있어 클릭이 막힘';
  if (/not visible|outside of the viewport/.test(m)) return '화면에 보이지 않거나 화면 밖에 있어 클릭 불가';
  if (/not enabled|disabled/.test(m)) return '비활성화 상태라 클릭 불가';
  if (/Timeout/.test(m)) return '클릭 시간 초과 (요소가 움직이거나 가려져 있음)';
  if (/detached/.test(m)) return '클릭 직전에 요소가 사라짐(다시 그려짐)';
  return firstLine(m);
}
async function runPool(items, size, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) { const it = items[i++]; await fn(it); } });
  await Promise.all(workers);
}
