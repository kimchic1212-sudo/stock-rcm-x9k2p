// POS 서울 중계 (NODE_OPTIONS="--require ./pw_relay.js" 로 미리 불러 씀)
// 신세계 클라우드POS가 해외 IP를 막아서(2026-12-21~) 미국에서 도는 GitHub 수집은 이 파일로
// POS 사이트 요청을 서울 중계기(Vercel icn1, Desktop/pos-relay)로 돌린다.
// - POS_RELAY_URL, POS_RELAY_KEY 가 둘 다 있을 때만 동작. 없으면 아무것도 안 함(매장 PC 직접 실행은 그대로)
// - 화면 파일(js·css 등)은 처음 한 번만 중계로 받아 .relay_cache 에 두고 재사용 → 중계량 최소화
// - 그림·글꼴은 수집에 필요 없어서 받지 않음
// - 요청·응답 내용(아이디·비밀번호 포함)은 기록하지 않는다
const RELAY = process.env.POS_RELAY_URL;
const KEY = process.env.POS_RELAY_KEY;

if (RELAY && KEY) {
  const path = require('path');
  const fs = require('fs');
  const crypto = require('crypto');
  const pw = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));

  const HOST = 'cloudposoffice.shinsegae.com';
  const CACHE = process.env.POS_RELAY_CACHE || path.join(process.cwd(), '.relay_cache');
  fs.mkdirSync(CACHE, { recursive: true });
  const stats = { relayed: 0, relayKB: 0, cached: 0, stored: 0, blocked: 0, fail: 0 };

  const STATIC_EXT = /\.(js|css|xml|txt|html?|json|svg|ico)$/i;
  const isStatic = (u, method) =>
    method === 'GET' && (STATIC_EXT.test(u.pathname) || (/\.wq$/i.test(u.pathname) && !/serverTime/i.test(u.pathname)));
  // 사이트가 매번 ?뒤에 다른 값을 붙여서(캐시 방지) 경로만으로 저장. 사이트 갱신을 따라가도록 3일 지나면 다시 받음
  const cacheFile = (u) => path.join(CACHE, crypto.createHash('sha1').update(u.pathname).digest('hex'));
  const CACHE_TTL_MS = 3 * 24 * 3600 * 1000;
  const fresh = (f) => { try { return Date.now() - fs.statSync(f + '.body').mtimeMs < CACHE_TTL_MS && fs.existsSync(f + '.meta'); } catch { return false; } };

  function parseSetCookie(sc) {
    const [nv, ...attrs] = sc.split(';');
    const i = nv.indexOf('=');
    const c = { name: nv.slice(0, i).trim(), value: nv.slice(i + 1).trim(), domain: HOST, path: '/' };
    for (const a of attrs) {
      const j = a.indexOf('=');
      const k = (j < 0 ? a : a.slice(0, j)).trim().toLowerCase();
      const v = j < 0 ? '' : a.slice(j + 1).trim();
      if (k === 'path') c.path = v || '/';
      else if (k === 'domain' && v) c.domain = v;
      else if (k === 'httponly') c.httpOnly = true;
      else if (k === 'secure') c.secure = true;
      else if (k === 'samesite') c.sameSite = /^none$/i.test(v) ? 'None' : /^strict$/i.test(v) ? 'Strict' : 'Lax';
      else if (k === 'max-age' && v) c.expires = Math.floor(Date.now() / 1000) + Number(v);
      else if (k === 'expires' && !('expires' in c)) { const t = Date.parse(v); if (!isNaN(t)) c.expires = Math.floor(t / 1000); }
    }
    return c;
  }

  async function relay(req, ctx) {
    const u = new URL(req.url());
    const hdrs = { ...(await req.allHeaders().catch(() => req.headers())) };
    const jar = await ctx.cookies(req.url()).catch(() => []);
    if (jar.length) hdrs.cookie = jar.map((c) => `${c.name}=${c.value}`).join('; ');
    else delete hdrs.cookie;
    const r = await fetch(RELAY, {
      method: 'POST',
      headers: {
        'x-relay-key': KEY,
        'x-relay-method': req.method(),
        'x-relay-path': u.pathname + u.search,
        'x-relay-headers': Buffer.from(JSON.stringify(hdrs)).toString('base64'),
        'content-type': 'application/octet-stream',
      },
      body: req.postDataBuffer() || undefined,
      signal: AbortSignal.timeout(30000),
    });
    if (r.status !== 200) throw new Error(`중계기 응답 ${r.status} ${r.headers.get('x-relay-error') || ''}`.trim());
    const meta = JSON.parse(Buffer.from(r.headers.get('x-relay-meta') || '', 'base64').toString('utf8'));
    const body = Buffer.from(await r.arrayBuffer());
    stats.relayed++;
    stats.relayKB += body.length / 1024;
    if (process.env.POS_RELAY_DEBUG && body.length > 20000) console.log(`[relay] 큰 응답 ${req.method()} ${u.pathname} [${req.resourceType()}] ${(body.length / 1024).toFixed(0)}KB`);
    return { ...meta, body };
  }

  async function handle(route, ctx) {
    const req = route.request();
    let u;
    try { u = new URL(req.url()); } catch { return route.continue(); }
    if (u.host !== HOST) return route.continue();
    if (['image', 'font', 'media'].includes(req.resourceType())) { stats.blocked++; return route.abort(); }

    const st = isStatic(u, req.method());
    const file = st ? cacheFile(u) : null;
    if (st && fresh(file)) {
      const m = JSON.parse(fs.readFileSync(file + '.meta', 'utf8'));
      stats.cached++;
      return route.fulfill({ status: m.status, headers: m.headers, body: fs.readFileSync(file + '.body') });
    }
    try {
      const r = await relay(req, ctx);
      if (r.setCookie && r.setCookie.length) {
        await ctx.addCookies(r.setCookie.map(parseSetCookie)).catch((e) => console.log(`[relay] 쿠키 저장 실패: ${e.message}`));
      }
      if (st && r.status === 200) {
        fs.writeFileSync(file + '.body', r.body);
        fs.writeFileSync(file + '.meta', JSON.stringify({ status: r.status, headers: r.headers, url: u.pathname }));
        stats.stored++;
      }
      return route.fulfill({ status: r.status, headers: r.headers, body: r.body });
    } catch (e) {
      stats.fail++;
      console.log(`[relay] 실패 ${req.method()} ${u.pathname}: ${e.message}`);
      return route.abort('failed');
    }
  }

  const origLaunch = pw.chromium.launch.bind(pw.chromium);
  pw.chromium.launch = async (opts) => {
    const b = await origLaunch(opts);
    const nc = b.newContext.bind(b);
    b.newContext = async (o) => { const c = await nc(o); await c.route('**/*', (r) => handle(r, c)); return c; };
    const np = b.newPage.bind(b);
    b.newPage = async (o) => { const p = await np(o); await p.route('**/*', (r) => handle(r, p.context())); return p; };
    return b;
  };
  console.log('[relay] POS 요청을 서울 중계기로 보냄');
  process.on('exit', () => {
    console.log(`[relay] 중계 ${stats.relayed}건 ${stats.relayKB.toFixed(0)}KB · 저장본 사용 ${stats.cached}건 · 새로 저장 ${stats.stored}건 · 그림·글꼴 생략 ${stats.blocked}건 · 실패 ${stats.fail}건`);
  });
}
