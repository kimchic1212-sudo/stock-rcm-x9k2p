/**
 * shop_api.js — racement.co.kr 공홈 상품 목록 수집 (price_sync.js · price_report.js 공용, 2026-12-25)
 *
 * 예전에는 공홈 화면을 통째로 띄우고 목록이 뜨기를 기다렸다. GitHub 서버에서 화면이 안 뜨면 0개로 끝났다(12/12 · 12/16 · 12/25).
 * 지금은 ① 화면이 쓰는 상품 목록 주소에 바로 요청하고 ② 안 되면 화면을 띄워 읽고 ③ 그래도 안 되면 5분 쉬고 처음부터 다시 한다.
 * 끝까지 읽었는지(전체의 98% 이상)는 부르는 쪽에서도 다시 확인하고, 모자라면 저장하지 않는다.
 */
const API = 'https://shop-api.e-ncp.com/products/search';
// 공홈이 모든 방문자 브라우저에 내려 주는 공개 값(비밀 아님). 공홈이 바꾸면 ①이 실패하고 ②로 넘어간다
const HEADERS = { clientid: 'rc1WMJc07cwefntDdmOCoQ==', platform: 'PC', version: '1.0', accept: 'application/json' };
const PAGE_SIZE = 100, SALE_CATEGORY = '933746';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isComplete = r => !!r && r.total > 0 && r.items.length >= r.total * 0.98;

/** 한 쪽씩 끝까지 읽어 상품번호로 중복을 없앤다. 못 읽은 쪽이 있으면 거기서 멈춘다(어차피 못 쓰는 목록) */
async function readAll(readPage) {
  const byNo = new Map();
  let total = 0;
  for (let n = 1, pages = 1; n <= pages; n++) {
    const r = await readPage(n);
    if (!r || !r.items.length) break;
    if (n === 1) { total = r.total; pages = Math.ceil(total / PAGE_SIZE); }
    for (const p of r.items) byNo.set(String(p.productNo), p);
  }
  return { items: [...byNo.values()], total };
}

async function directPage(category, n, log) {
  const q = new URLSearchParams({
    'order.by': 'RECENT_PRODUCT', 'order.direction': 'DESC', 'filter.saleStatus': 'ALL_CONDITIONS', 'filter.soldout': 'true',
    pageNumber: String(n), pageSize: String(PAGE_SIZE), hasTotalCount: 'true',
  });
  if (category) q.set('categoryNos', category);
  for (let a = 1; a <= 3; a++) {
    let why;
    try {
      const res = await fetch(`${API}?${q}`, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
      const j = res.ok ? await res.json() : null;
      if (j && Array.isArray(j.items) && j.items.length) return { items: j.items, total: j.totalCount || 0 };
      why = res.ok ? '빈 응답' : `HTTP ${res.status}`;
    } catch (e) { why = (e.cause && e.cause.code) || e.name || String(e); }
    log(`바로 요청 ${n}쪽 실패 ${a}/3 (${why})`);
    if (a < 3) await sleep(3000 * a);
  }
  return null;
}

async function readByBrowser(category, log) {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const from = category || SALE_CATEGORY;
  async function once(n) {
    const page = await browser.newPage();
    try {
      let got = null;
      await page.route('**/products/search**', async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('categoryNos') !== from) { await route.continue(); return; }   // 추천 상품 같은 다른 목록은 그대로 둔다
        if (!category) url.searchParams.delete('categoryNos');
        url.searchParams.set('pageSize', String(PAGE_SIZE)); url.searchParams.set('pageNumber', String(n)); url.searchParams.set('hasTotalCount', 'true');
        await route.continue({ url: url.toString() });
      });
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 40000);
        page.on('response', async resp => {
          if (!resp.url().includes('/products/search')) return;
          const s = new URL(resp.url()).searchParams;
          if (s.get('pageSize') !== String(PAGE_SIZE) || s.get('pageNumber') !== String(n) || (s.get('categoryNos') || '') !== (category || '')) return;
          try { const j = await resp.json(); if (j.items) { got = { items: j.items, total: j.totalCount || 0 }; clearTimeout(timer); resolve(); } } catch (e) {}
        });
        page.goto('https://racement.co.kr/products?categoryNo=' + from, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
      });
      return got;
    } finally { await page.close(); }
  }
  try {
    return await readAll(async n => {
      for (let a = 1; a <= 3; a++) {
        const r = await once(n);
        if (r && r.items.length) return r;
        log(`화면으로 ${n}쪽 실패 ${a}/3`);
        if (a < 3) await sleep(5000 * a);
      }
      return null;
    });
  } finally { await browser.close(); }
}

/**
 * @param category 카테고리 번호. 비우면 전체 상품
 * @param rounds   실패했을 때 처음부터 다시 도는 횟수(사이에 5분 쉼)
 * @returns {items, total} — 끝내 못 읽으면 가장 많이 읽은 것을 준다. 부르는 쪽이 98%를 확인할 것
 */
async function collectProducts({ category = '', rounds = 3, waitMs = 5 * 60000, log = console.log, only = process.env.SHOP_ONLY || '' } = {}) {
  const ways = [
    ['바로 요청', () => readAll(n => directPage(category, n, log))],
    ['화면으로', () => readByBrowser(category, log)],
  ].filter(w => !only || only === (w[0] === '바로 요청' ? 'direct' : 'browser'));
  let best = { items: [], total: 0 };
  for (let round = 1; round <= rounds; round++) {
    for (const [name, read] of ways) {
      let r = null;
      try { r = await read(); } catch (e) { log(`${name} 오류: ${String(e.message || e).slice(0, 160)}`); }
      if (r) log(`${name}: ${r.items.length} / ${r.total}개`);
      if (isComplete(r)) return r;
      if (r && r.items.length > best.items.length) best = r;
    }
    if (round < rounds) { log(`공홈을 끝까지 못 읽음 — 5분 뒤 다시 (${round}/${rounds})`); await sleep(waitMs); }
  }
  return best;
}

module.exports = { collectProducts, isComplete };
