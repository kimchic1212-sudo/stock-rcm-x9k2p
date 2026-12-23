/**
 * price_sync.js — racement.co.kr 공홈 할인가를 재고조회시스템 "기획전" 레이어에 자동 반영
 *
 * 엑셀로 관리하는 inventory.json의 소비자가(정가)는 건드리지 않는다.
 * 대신 앱이 이미 갖고 있는 기획전(promotions.json) 메커니즘에 자동 생성 항목을
 * 하나 써서, 화면에는 "정가 대비 할인가"로 자동 표시되게 한다.
 * (기획전 우선순위: 이 자동 항목은 배열 맨 뒤에 붙여서, 관리자가 수동으로
 *  만든 기획전이 있으면 그게 항상 우선 적용되도록 함 — findPromoForCode가 첫 매치를 씀)
 */
const https = require('https');
const { chromium } = require('playwright');

const DATA_OWNER = 'kimchic1212-sudo';
const DATA_REPO  = 'stock-rcm-data';
const DATA_BRANCH = 'main';
const GH_TOKEN = process.env.DATA_REPO_PAT || process.env.GITHUB_TOKEN || '';
const AUTO_PROMO_ID = 'auto-price-sync';
const AUTO_PROMO_NAME = '공홈 가격 자동반영';
const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || '';
const SLACK_CHANNEL = 'C0BQF5VJJ3V'; // #가격-재고알림
// 이전 대비 매칭 개수가 이 비율 밑으로 떨어지면 "스크래핑 실패"로 간주하고 저장을 건너뜀
// (예전 항목이 적으면 오탐 나기 쉬우니 최소 개수 이상일 때만 이 안전장치 적용)
const DROP_GUARD_RATIO = 0.5;
const DROP_GUARD_MIN_PREV = 20;

function log(msg) { console.log(`[${new Date().toLocaleTimeString()}] ${msg}`); }

// 텔레그램 HTML(<b>,<i>) → 슬랙 mrkdwn(*,_)
function toSlackText(html) {
  return html.replace(/<b>(.*?)<\/b>/gs, '*$1*').replace(/<i>(.*?)<\/i>/gs, '_$1_').replace(/<\/?[^>]+>/g, '');
}

function sendTelegram(text) {
  return new Promise((resolve) => {
    if (!BOT_TOKEN || !CHAT_ID) { log('[Telegram skip] BOT_TOKEN/CHAT_ID 미설정'); resolve(); return; }
    const body = JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'HTML' });
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${BOT_TOKEN}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => { res.resume(); resolve(); });
    req.on('error', e => { console.error('[Telegram error]', e.message); resolve(); });
    req.write(body); req.end();
  });
}

function sendSlack(html) {
  return new Promise((resolve) => {
    if (!SLACK_BOT_TOKEN) { log('[Slack skip] SLACK_BOT_TOKEN 미설정'); resolve(); return; }
    const body = JSON.stringify({ channel: SLACK_CHANNEL, text: toSlackText(html), mrkdwn: true });
    const req = https.request({
      hostname: 'slack.com',
      path: '/api/chat.postMessage',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Length': Buffer.byteLength(body) }
    }, res => { res.resume(); resolve(); });
    req.on('error', e => { console.error('[Slack error]', e.message); resolve(); });
    req.write(body); req.end();
  });
}

// 텔레그램은 계정 삭제 예정으로 발송 정지 (2026-08-17) — sendTelegram은 필요시 재사용할 수 있도록 남겨둠
async function broadcast(text) {
  await sendSlack(text);
}

function ghRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: 'api.github.com', path, method,
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'RACEMENT-price-sync',
        ...(bodyStr && { 'Content-Length': Buffer.byteLength(bodyStr) })
      }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (e) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// 큰 파일(Contents API의 1MB 인라인 한도 초과)도 안전하게 읽기 위해 Git Blob API 사용
async function loadJsonFile(path) {
  const meta = await ghRequest('GET', `/repos/${DATA_OWNER}/${DATA_REPO}/contents/${path}`);
  if (meta.status !== 200) return { data: null, sha: null };
  if (meta.body.content) {
    return { data: JSON.parse(Buffer.from(meta.body.content, 'base64').toString('utf8')), sha: meta.body.sha };
  }
  const blob = await ghRequest('GET', `/repos/${DATA_OWNER}/${DATA_REPO}/git/blobs/${meta.body.sha}`);
  return { data: JSON.parse(Buffer.from(blob.body.content, blob.body.encoding).toString('utf8')), sha: meta.body.sha };
}

async function saveJsonFile(path, data, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { sha } = await loadJsonFile(path); // 매 시도마다 최신 sha 재확인 (동시쓰기 대비)
    const res = await ghRequest('PUT', `/repos/${DATA_OWNER}/${DATA_REPO}/contents/${path}`, {
      message, branch: DATA_BRANCH,
      content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'),
      ...(sha && { sha }),
    });
    if (res.status === 200 || res.status === 201) return true;
    if (res.status === 409 || res.status === 422) { log(`저장 충돌(${res.status}), 재시도 ${attempt + 1}/3`); continue; }
    throw new Error(`GitHub 저장 실패: ${res.status} ${JSON.stringify(res.body)}`);
  }
  throw new Error('저장 실패: 재시도 초과');
}

// ── racement.co.kr 전체 상품 수집 후 즉시할인 상품만 추림 (카테고리 제한 없음) ──
async function getDiscountedProducts() {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const all = [];

  async function fetchPage(pageNum) {
    const page = await browser.newPage();
    let items = [], total = 0;
    await page.route('**/products/search**', async route => {
      let url = route.request().url();
      // SALE 카테고리로 제한하지 않는다 — 공개 즉시할인 중에는 SALE 카테고리에 안 들어 있는 상품이 있다 (2026-10-01)
      url = url.replace(/categoryNos=\d+&?/, '').replace(/&$/, '');
      url = url.replace(/pageSize=\d+/, 'pageSize=100').replace(/pageNumber=\d+/, `pageNumber=${pageNum}`);
      if (!url.includes('hasTotalCount')) url += '&hasTotalCount=true';
      await route.continue({ url });
    });
    await new Promise(resolve => {
      page.on('response', async resp => {
        if (resp.url().includes('products/search') && !resp.url().includes('categoryNos=') && resp.url().includes(`pageNumber=${pageNum}`)) {
          try {
            const j = await resp.json();
            if (j.items) { items = j.items; total = j.totalCount || 0; resolve(); }
          } catch (e) {}
        }
      });
      page.goto('https://racement.co.kr/products?categoryNo=933746', { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
      setTimeout(resolve, 40000);
    });
    await page.close();
    log(`Page ${pageNum}: ${items.length} / ${total}`);
    return { items, total };
  }


  // 공홈 화면이 GitHub 서버에서 가끔 늦게 떠서 응답을 못 잡고 0개로 넘어가던 문제(2026-12-12·12-16) —
  // 0개면 잠깐 쉬었다가 최대 3번까지 다시 연다. 마지막 페이지도 1개 이상이라 0개는 늘 실패다.
  async function fetchPageRetry(pageNum) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await fetchPage(pageNum);
      if (r.items.length > 0) return r;
      if (attempt < 3) { log(`Page ${pageNum}: 응답 없음 — 다시 시도 ${attempt + 1}/3`); await new Promise(res => setTimeout(res, 5000 * attempt)); }
    }
    return { items: [], total: 0 };
  }

  const first = await fetchPageRetry(1);
  all.push(...first.items);
  const totalPages = Math.ceil(first.total / 100);
  for (let p = 2; p <= totalPages; p++) {
    const { items } = await fetchPageRetry(p);
    all.push(...items);
  }

  await browser.close();
  const unique = Object.values(all.reduce((acc, p) => { acc[p.productNo] = p; return acc; }, {}));
  const discounted = unique.filter(p => p.immediateDiscountAmt > 0);
  // 수집이 끝까지 됐는지, 할인 종료일이 이미 지난 상품이 얼마나 되는지 — 할인 상품 수가 급감했을 때
  // "스크래핑 실패"와 "공홈 세일이 정상 종료"를 구분하는 근거 (2026-10-01)
  const nowKst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  discounted.scraped = unique.length;
  discounted.total = first.total;
  discounted.expired = unique.filter(p => p.immediateDiscountEndYmdt && p.immediateDiscountEndYmdt < nowKst && p.immediateDiscountEndYmdt < '2999').length;
  return discounted;
}

// ── 공홈 CLEARANCE 카테고리(1293433) 상품번호 수집 (2026-12-16) — 앱의 '클리어런스' 칩·카드 표시용.
//    실패하거나 끝까지 못 읽으면 null → 이전 목록을 그대로 둔다(가격 반영은 영향 없음).
const CLEARANCE_CATEGORY = '1293433';
async function getClearanceProductNos() {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    async function fetchPage(pageNum) {
      const page = await browser.newPage();
      let items = [], total = 0;
      await page.route('**/products/search**', async route => {
        let url = route.request().url();
        if (!url.includes('categoryNos=')) { await route.continue(); return; }
        url = url.replace(/pageSize=\d+/, 'pageSize=100').replace(/pageNumber=\d+/, `pageNumber=${pageNum}`);
        if (!url.includes('hasTotalCount')) url += '&hasTotalCount=true';
        await route.continue({ url });
      });
      await new Promise(resolve => {
        page.on('response', async resp => {
          const u = resp.url();
          if (u.includes('products/search') && u.includes('categoryNos=' + CLEARANCE_CATEGORY) && u.includes(`pageNumber=${pageNum}`)) {
            try { const j = await resp.json(); if (j.items) { items = j.items; total = j.totalCount || 0; resolve(); } } catch (e) {}
          }
        });
        page.goto('https://racement.co.kr/products?categoryNo=' + CLEARANCE_CATEGORY, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
        setTimeout(resolve, 40000);
      });
      await page.close();
      return { items, total };
    }
    async function retry(n) {
      for (let a = 1; a <= 3; a++) { const r = await fetchPage(n); if (r.items.length > 0) return r; await new Promise(res => setTimeout(res, 5000 * a)); }
      return { items: [], total: 0 };
    }
    const first = await retry(1);
    if (!first.items.length) return null;
    const all = [...first.items];
    for (let p = 2; p <= Math.ceil(first.total / 100); p++) all.push(...(await retry(p)).items);
    const nos = [...new Set(all.map(x => String(x.productNo)))];
    log(`클리어런스 카테고리: ${nos.length} / ${first.total}개 수집`);
    return nos.length >= first.total * 0.98 ? nos : null;
  } catch (e) { log('클리어런스 수집 실패: ' + e.message); return null; }
  finally { await browser.close(); }
}

// ── 할인 표시 할 일 건수 (2026-12-17) — 재고조회 '오늘 할 일 → 할인 표시'와 같은 판정(app.js getPriceTagStatus·findPromoForCode 이식).
//    DP(전시) 중이고 부산 재고가 있는 상품만, 지금 적용 할인율과 직원이 체크해 둔 할인율(__priceTags)을 비교해 신규·변경·종료를 센다. 품번은 싣지 않고 건수만.
// 연도는 등록한 날(id = 등록 시각) 기준으로 아직 안 끝난 가장 가까운 해 — app.js _parsePromoPeriod와 같은 규칙 (2026-12-23)
function _periodRange(period, nowKst, id) {
  const m = (period || '').match(/(\d{1,2})[\/.](\d{1,2}).*?[~～\-–—].*?(\d{1,2})[\/.](\d{1,2})/);
  if (!m) return null;
  const [sm, sd, em, ed] = m.slice(1).map(Number);
  const ms = Number(id);
  const anchor = ms > 1.6e12 && ms < 4e12 ? ms + 9 * 3600e3 - 7 * 864e5 : nowKst.getTime() - 60 * 864e5;
  for (let y = new Date(anchor).getUTCFullYear() - 1; ; y++) {
    const end = Date.UTC(em < sm ? y + 1 : y, em - 1, ed, 23, 59, 59, 999);
    if (end >= anchor) return { start: Date.UTC(y, sm - 1, sd), end };
  }
}
function computePriceTagCounts({ inv, promotions, display, overrides }) {
  const nowKst = new Date(Date.now() + 9 * 3600e3), nowMs = nowKst.getTime();
  const active = pr => { const r = _periodRange(pr.meta && pr.meta.period, nowKst, pr.id); return !r || (nowMs >= r.start && nowMs <= r.end); };
  const weeklyCat = (promotions.find(pr => pr.meta && pr.meta.weeklyCategory) || { meta: {} }).meta.weeklyCategory || null;
  const storeOnly = pr => /오프라인|매장\s*(단독|전용|온리|only)/i.test(String((pr.meta && pr.meta.name) || '') + ' ' + String((pr.meta && pr.meta.period) || ''));
  const priceFor = (code, rrp) => {
    let best = null;
    for (const pr of promotions) {
      if (!active(pr)) continue;
      const it = pr.items && pr.items[code]; if (!it) continue;
      let price = null;
      if (it.targetCat === weeklyCat && it.weeklyPrice && rrp > 0 && it.weeklyPrice < rrp) price = it.weeklyPrice;
      else if (it.finalPrice && rrp > 0 && it.finalPrice < rrp) price = it.finalPrice;
      else if (it.finalRate > 0 && rrp > 0) { const c = Math.round(rrp * (1 - it.finalRate) / 10) * 10; if (c < rrp) price = c; }
      if (price === null) continue;
      if (best === null || price < best) best = price;
    }
    return best;
  };
  const tags = (overrides && overrides.__priceTags && typeof overrides.__priceTags === 'object') ? overrides.__priceTags : {};
  const byCode = new Map();
  for (const r of inv.rows) {
    const code = String(r['품번'] || '').trim(); if (!code) continue;
    const o = byCode.get(code) || { rrp: Number(r['소비자가']) || 0, busan: 0 };
    o.busan += Number(r['매장 (부산)']) || 0; byCode.set(code, o);
  }
  const counts = { new: 0, chg: 0, end: 0, done: 0 };
  for (const [code, o] of byCode) {
    if (!(o.busan > 0)) continue;
    if (!display[code] || !Object.keys(display[code]).length) continue;
    const price = priceFor(code, o.rrp);
    const rate = (price && o.rrp > 0) ? Math.round((1 - price / o.rrp) * 100) : 0;
    const tag = tags[code], prev = tag ? (Number(tag.rate) || 0) : 0;
    if (rate > 0) { if (!tag || prev <= 0) counts.new++; else if (prev !== rate) counts.chg++; else counts.done++; }
    else if (prev > 0) counts.end++;
  }
  return counts;
}

// 앱(재고조회) 상단 경고 배너·허브 헬스체크가 읽는 실행 상태 — 마지막 성공 시각을 유지한다
async function writeStatus(ok, message, count) {
  try {
    const { data: prev } = await loadJsonFile('price_status.json');
    const now = new Date().toISOString();
    await saveJsonFile('price_status.json', {
      ok, message, count: count ?? null, lastRunAt: now,
      lastSuccessAt: ok ? now : (prev && prev.lastSuccessAt) || null,
    }, `price_status: ${ok ? 'ok' : 'FAIL'}`);
  } catch (e) { console.error('상태 기록 실패:', e.message); }
}

async function main() {
  if (!GH_TOKEN) throw new Error('DATA_REPO_PAT(또는 GITHUB_TOKEN) 미설정');

  log('inventory.json 로드 중...');
  const { data: inv } = await loadJsonFile('inventory.json');
  if (!inv || !inv.rows) throw new Error('inventory.json 로드 실패');

  // 상품번호(샵바이) → 품번 매핑 (한 품번에 사이즈별로 여러 행이 있지만 샵바이번호는 동일)
  const shopNoToCode = new Map();
  for (const r of inv.rows) {
    const shopNo = String(r['상품번호(샵바이)'] || '').trim();
    const code = String(r['품번'] || '').trim();
    if (shopNo && code && !shopNoToCode.has(shopNo)) shopNoToCode.set(shopNo, code);
  }
  log(`재고 상품 매핑: ${shopNoToCode.size}개 품번 (샵바이번호 보유)`);

  log('공홈 할인 상품 수집 중...');
  const discounted = await getDiscountedProducts();
  log(`공홈 할인 상품: ${discounted.length}개`);

  const items = {};
  let matched = 0;
  for (const p of discounted) {
    const code = shopNoToCode.get(String(p.productNo));
    if (!code) continue;
    const finalPrice = p.salePrice - p.immediateDiscountAmt;
    if (finalPrice <= 0) continue;
    items[code] = {
      targetCat: '', weeklyPrice: null, weeklyRate: 0,
      finalPrice, finalRate: 0,
      eventPrice: null, eventRate: 0, couponRate: 0,
    };
    matched++;
  }
  log(`재고 매칭 성공: ${matched}개 품번 → 자동 기획전 반영`);

  log('promotions.json 로드 중 (이전 결과와 비교용)...');
  const { data: promoData } = await loadJsonFile('promotions.json');
  const promotions = (promoData && Array.isArray(promoData.promotions)) ? promoData.promotions : [];
  const prevAuto = promotions.find(pr => pr.id === AUTO_PROMO_ID);
  const prevCount = prevAuto ? Object.keys(prevAuto.items || {}).length : 0;
  log(`이전 자동반영 품번 수: ${prevCount}개`);

  // ── 안전장치 0: 재시도해도 일부 페이지를 못 읽었으면 저장하지 않는다. 몇 페이지만 빠져도
  //    그 상품들이 '할인 종료'로 잘못 기록되는데, 아래 급감 안전장치(절반 이하)로는 못 막는다 (2026-12-16)
  if (!discounted.total || discounted.scraped < discounted.total * 0.98) {
    const why = discounted.total ? `전체 ${discounted.total}개 중 ${discounted.scraped}개만 수집` : '첫 페이지부터 응답 없음';
    log(`[SKIP] 공홈 수집 불완전(${why}) — 저장 건너뜀, 기존 데이터 유지`);
    await broadcast(`⚠️ <b>가격 자동동기화 건너뜀</b>\n공홈 상품 목록을 끝까지 못 읽었습니다(${why}, 3번 재시도).\n기존 할인가는 그대로 유지했습니다. 다음 실행에서 다시 시도합니다.`);
    await writeStatus(false, `공홈 수집 불완전 (${why})`, matched);
    process.exit(1);
  }

  // ── 안전장치: 스크래핑이 일부만 되거나 실패해서 매칭 개수가 급감하면,
  //    잘 반영되던 할인가들이 전부 정가로 되돌아가는 "역행"을 막기 위해 저장을 건너뜀 ──
  // 단, 카테고리를 끝까지 읽었고(읽은 수 ≥ 전체의 98%) 읽은 상품 절반 이상의 할인 종료일이 이미 지났다면
  // 실패가 아니라 공홈 세일이 정상 종료된 것 — 끝난 할인가가 앱에 계속 남지 않도록 그대로 반영한다.
  const completeScrape = discounted.total >= 100 && discounted.scraped >= discounted.total * 0.98;
  // 전체 상품을 읽으므로 '종료일 지난 상품 수'는 전체가 아니라 이전 자동 할인 개수와 비교한다
  const saleEnded = completeScrape && discounted.expired >= prevCount * 0.5;
  if (prevCount >= DROP_GUARD_MIN_PREV && matched < prevCount * DROP_GUARD_RATIO && saleEnded) {
    log(`[세일 종료] 이전(${prevCount}) → ${matched}개: 전체 ${discounted.scraped}/${discounted.total}개 수집, 할인 종료일 지난 상품 ${discounted.expired}개 — 정상 종료로 보고 반영`);
    await broadcast(`ℹ️ <b>공홈 할인 종료 반영</b>
공홈 즉시할인이 끝나 자동 할인가를 ${prevCount}개 → ${matched}개로 정리했습니다. (전체 ${discounted.scraped}개 수집, 할인 종료일 지난 상품 ${discounted.expired}개)`);
  } else if (prevCount >= DROP_GUARD_MIN_PREV && matched < prevCount * DROP_GUARD_RATIO) {
    const warnMsg = `⚠️ <b>가격 자동동기화 건너뜀</b>\n이전 ${prevCount}개 → 이번 ${matched}개로 급감 (공홈 스크래핑 실패 의심)\n기존 할인가는 그대로 유지했습니다. 확인이 필요합니다.`;
    log(`[SKIP] 이전(${prevCount}) 대비 급감(${matched}) — 저장 건너뜀, 기존 데이터 유지`);
    await broadcast(warnMsg);
    await writeStatus(false, `공홈 상품 수 급감 (이전 ${prevCount}개 → ${matched}개)`, matched);
    process.exit(1);
  }

  if (process.env.DRY_RUN) {
    log('[DRY_RUN] 저장 생략. 계산된 항목 일부:');
    console.log(JSON.stringify(Object.fromEntries(Object.entries(items).slice(0, 5)), null, 2));
    return;
  }

  // ── 가격 변동 기록 (2026-12-05) — 재고조회 카드의 '신규할인·할인↑·할인↓·할인종료' 배지·필터용.
  //    이전 자동반영과 비교해 바뀐 품번에 chg = { kind, at, prevPrice } 를 붙이고, 그대로면 이전 chg를 이어 간다.
  //    할인이 끝난 품번은 items에서 빠지므로 meta.ended 에 따로 남긴다 (14일 보관).
  const todayKst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const prevItems = (prevAuto && prevAuto.items) || {};
  let nChg = 0;
  for (const code of Object.keys(items)) {
    const prev = prevItems[code], now = items[code];
    if (!prev || !prev.finalPrice) { now.chg = { kind: 'start', at: todayKst, prevPrice: null }; nChg++; }
    else if (now.finalPrice < prev.finalPrice) { now.chg = { kind: 'up', at: todayKst, prevPrice: prev.finalPrice }; nChg++; }
    else if (now.finalPrice > prev.finalPrice) { now.chg = { kind: 'down', at: todayKst, prevPrice: prev.finalPrice }; nChg++; }
    else if (prev.chg) now.chg = prev.chg;
  }
  const keepFrom = new Date(Date.now() + 9 * 3600e3 - 14 * 86400e3).toISOString().slice(0, 10);
  const ended = ((prevAuto && prevAuto.meta && prevAuto.meta.ended) || []).filter(e => e && e.at >= keepFrom && !items[e.code]);
  for (const code of Object.keys(prevItems)) {
    if (!items[code] && !ended.some(e => e.code === code)) { ended.push({ code, at: todayKst, prevPrice: prevItems[code].finalPrice || null }); nChg++; }
  }
  log(`가격 변동 기록: 오늘 ${nChg}건 (할인종료 보관 ${ended.length}건)`);

  log('promotions.json 갱신 중...');
  const withoutAuto = promotions.filter(pr => pr.id !== AUTO_PROMO_ID);
  // 클리어런스: 샵바이 상품번호 → 품번. 수집 실패(null)면 이전 목록 유지
  let clearance = (prevAuto && prevAuto.meta && prevAuto.meta.clearance) || [];
  const clrNos = await getClearanceProductNos();
  if (clrNos) {
    clearance = [...new Set(clrNos.map(n => shopNoToCode.get(n)).filter(Boolean))];
    log(`클리어런스 재고 매칭: ${clearance.length}개 품번`);
  } else log('클리어런스 목록 수집 실패 — 이전 목록 유지');
  const autoPromo = {
    id: AUTO_PROMO_ID,
    meta: { name: AUTO_PROMO_NAME, period: '', ended, clearance },
    items,
  };
  // 맨 뒤에 추가 — 관리자가 수동으로 만든 기획전이 같은 품번을 갖고 있으면 그쪽이 우선 적용됨
  const nextPromotions = matched > 0 ? [...withoutAuto, autoPromo] : withoutAuto;

  await saveJsonFile('promotions.json', { promotions: nextPromotions },
    `price_sync: 공홈 가격 자동반영 (${matched}개, ${new Date().toISOString()})`);

  log(`완료! ${matched}개 품번 자동 할인가 반영됨`);

  // 할인 표시 할 일 건수를 price_tag_todo.json에 남긴다 (실패해도 동기화 결과에는 영향 없음)
  try {
    const { data: display } = await loadJsonFile('display_items.json');
    const { data: overrides } = await loadJsonFile('stock_overrides.json');
    const tc = computePriceTagCounts({ inv, promotions: nextPromotions, display: display || {}, overrides: overrides || {} });
    const todo = tc.new + tc.chg + tc.end;
    log(`할인 표시: 할 일 ${todo} (신규 ${tc.new} · 변경 ${tc.chg} · 종료 ${tc.end}), 완료 ${tc.done}`);
    // 슬랙에 따로 보내지 않고 파일로만 남긴다 — 10:05 아침 브리핑(매장관리 send-morning)이 읽어 한 통에 합쳐 보낸다 (2026-12-17 사용자 요청)
    await saveJsonFile('price_tag_todo.json', { at: new Date().toISOString(), date: todayKst, new: tc.new, chg: tc.chg, end: tc.end, done: tc.done },
      `price_tag_todo: 할 일 ${todo}`);
  } catch (e) { log('할인 표시 건수 계산 실패(무시): ' + e.message); }
  await writeStatus(true, `${matched}개 반영`, matched);
}

main().catch(async e => { console.error('Fatal:', e); if (GH_TOKEN) await writeStatus(false, String(e.message || e).slice(0, 120)); process.exit(1); });
