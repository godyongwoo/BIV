// BIV data collector — runs in GitHub Actions every ~10 minutes.
// Fetches public market data server-side (no CORS limits) and writes site/data/market.json.
// Any source that fails keeps its previous value from the live site, so the page never goes blank.
import fs from 'node:fs/promises';

const OUT = 'site/data/market.json';
const UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  'Accept': 'application/json,text/plain,text/csv,*/*',
  'Accept-Language': 'en-US,en;q=0.9'
};
const errors = [];

async function get(url, headers = {}, type = 'json') {
  const r = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return type === 'json' ? r.json() : r.text();
}
async function attempt(name, fn) {
  try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); return undefined; }
}
const round = (x, d = 4) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

// ---- previous snapshot (from the deployed site) ----
async function previous() {
  const base = (process.env.SITE_URL || '').replace(/\/$/, '');
  if (!base) return {};
  try { return await get(`${base}/data/market.json?t=${Date.now()}`); } catch { return {}; }
}

// ---- Yahoo Finance daily series ----
async function yahoo(symbol) {
  let d;
  for (const host of ['query1', 'query2']) {
    try { d = await get(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d`); break; }
    catch (e) { if (host === 'query2') throw e; }
  }
  const r = d.chart.result[0];
  const closes = r.indicators.quote[0].close;
  const series = r.timestamp.map((t, i) => [t, closes[i]]).filter((x) => x[1] != null);
  const price = r.meta.regularMarketPrice ?? series.at(-1)[1];
  const mt = r.meta.regularMarketTime ?? series.at(-1)[0];
  const lastIsToday = new Date(series.at(-1)[0] * 1000).toISOString().slice(0, 10) === new Date(mt * 1000).toISOString().slice(0, 10);
  const hist = lastIsToday ? series.slice(0, -1) : series; // completed daily closes before the current price
  const prevClose = hist.at(-1)?.[1] ?? r.meta.chartPreviousClose;
  const back = (n) => (hist.length >= n ? hist[hist.length - n][1] : null);
  const chg = (base) => (base ? (price / base - 1) * 100 : null);
  return {
    price: round(price), prevClose: round(prevClose), changePct: round(chg(prevClose), 3),
    d5: round(chg(back(5)), 3), d20: round(chg(back(20)), 3), time: new Date(mt * 1000).toISOString(),
    series: series.map(([t, c]) => [new Date(t * 1000).toISOString().slice(0, 10), round(c)])
  };
}
// ---- Yahoo intraday (includes pre/after-market) — for the one-page market sheet ----
async function yahooIntra(symbol, range = '1d', interval = '5m') {
  let d;
  for (const host of ['query1', 'query2']) {
    try { d = await get(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=true`); break; }
    catch (e) { if (host === 'query2') throw e; }
  }
  const r = d.chart.result[0];
  const closes = r.indicators.quote[0].close;
  const pts = (r.timestamp || []).map((t, i) => [t, closes[i]]).filter((x) => x[1] != null);
  const last = pts.at(-1);
  const price = last ? last[1] : r.meta.regularMarketPrice;
  const prevClose = r.meta.chartPreviousClose ?? r.meta.previousClose;
  return {
    price: round(price), prevClose: round(prevClose), regular: round(r.meta.regularMarketPrice),
    changePct: prevClose ? round((price / prevClose - 1) * 100, 3) : null,
    time: new Date((last ? last[0] : r.meta.regularMarketTime) * 1000).toISOString(), pts
  };
}
const STOCKS = [['MSTR', '스트레티지'], ['COIN', '코인베이스'], ['HOOD', '로빈후드'], ['IREN', '아이렌'], ['MARA', '마라 홀딩스'], ['CRCL', '서클']];
async function sheetExtras(prev) {
  const [es, wti, nqi, dom, ...stocks] = await Promise.all([
    attempt('es', () => yahoo('ES=F')),
    attempt('wti', () => yahoo('CL=F')),
    attempt('nqIntra', () => yahooIntra('NQ=F', '2d', '15m')),
    attempt('dominance', async () => {
      const g = await get('https://api.coingecko.com/api/v3/global');
      return round(g.data.market_cap_percentage.btc, 2);
    }),
    ...STOCKS.map(([s]) => attempt('stock ' + s, () => yahooIntra(s)))
  ]);
  const cut = Date.now() / 1000 - 24.5 * 3600;
  return {
    es: slim(es) ?? prev.es,
    wti: slim(wti) ?? prev.wti,
    nqIntra: nqi ? { time: nqi.time, pts: nqi.pts.filter(([t]) => t >= cut).map(([t, c]) => [t, round(c, 2)]) } : prev.nqIntra,
    btcDominance: dom ?? prev.btcDominance,
    stocks: STOCKS.map(([s, name], i) => {
      const q = stocks[i];
      const old = prev.stocks && prev.stocks.find((x) => x.symbol === s);
      return q ? { symbol: s, name, price: q.price, regular: q.regular, prevClose: q.prevClose, changePct: q.changePct, time: q.time } : (old || { symbol: s, name });
    })
  };
}
const slim = (q) => (q ? { price: q.price, prevClose: q.prevClose, changePct: q.changePct, time: q.time } : undefined);
const spark = (q, n = 30) => (q ? q.series.slice(-n).map((x) => x[1]) : undefined);
async function okxDaily(instId) {
  const d = await get(`https://www.okx.com/api/v5/market/candles?instId=${instId}&bar=1Dutc&limit=31`);
  const rows = d.data.map((c) => [+c[0], +c[1], +c[4]]).reverse(); // ts, open, close
  const last = rows.at(-1);
  return { price: last[2], changePct: round((last[2] / last[1] - 1) * 100, 3), spark: rows.slice(-30).map((r) => r[2]) };
}
async function upbitDaily(market) {
  const d = await get(`https://api.upbit.com/v1/candles/days?market=${market}&count=30`);
  return d.map((c) => c.trade_price).reverse();
}

// ---- Japan 10Y JGB (Ministry of Finance CSV) ----
async function jgb10() {
  const parse = (csv) => {
    const lines = csv.split(/\r?\n/);
    const hi = lines.findIndex((l) => /^Date,/.test(l));
    if (hi < 0) return [];
    const col = lines[hi].split(',').indexOf('10Y');
    return lines.slice(hi + 1).map((l) => l.split(',')).filter((c) => /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(c[0]) && Number.isFinite(parseFloat(c[col])))
      .map((c) => { const [y, m, d] = c[0].split('/'); return [`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`, parseFloat(c[col])]; });
  };
  const cur = parse(await get('https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv', {}, 'text'));
  let all = [];
  if (cur.length < 25) all = await attempt('jgb_all', async () => parse(await get('https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/historical/jgbcme_all.csv', {}, 'text'))) || [];
  const map = new Map([...all.slice(-80), ...cur]);
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
const onOrBefore = (series, date) => { let v = null; for (const [d, x] of series) { if (d <= date) v = x; else break; } return v; };

// ---- Fear & Greed ----
async function fgCrypto() {
  const d = await get('https://api.alternative.me/fng/?limit=8');
  const v = (i) => (d.data[i] ? Number(d.data[i].value) : null);
  return { value: v(0), label: d.data[0].value_classification, prev: v(1), weekAgo: v(7) };
}
async function fgStock() {
  const d = await get('https://production.dataviz.cnn.io/index/fearandgreed/graphdata', { Referer: 'https://edition.cnn.com/', Origin: 'https://edition.cnn.com' });
  const f = d.fear_and_greed;
  return { value: round(f.score, 1), label: f.rating, prev: round(f.previous_close, 1), weekAgo: round(f.previous_1_week, 1) };
}

// ---- BTC candles from OKX (fallback for the page's own request) ----
async function okxCandles() {
  const bars = { '1m': '1m', '5m': '5m', '15m': '15m', '1H': '1H', '4H': '4H', '1D': '1Dutc', '1W': '1Wutc' };
  const out = {};
  for (const [k, bar] of Object.entries(bars)) {
    const d = await get(`https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&limit=300&bar=${bar}`);
    out[k] = d.data.map((c) => [Number(c[0]) / 1000, +c[1], +c[2], +c[3], +c[4]]).reverse();
  }
  return out;
}
async function upbitUsdt() {
  const d = await get('https://api.upbit.com/v1/ticker?markets=KRW-USDT');
  return { price: d[0].trade_price, changePct: round(d[0].signed_change_rate * 100, 3) };
}

// ---- news headlines (RSS) → site/data/news.json ----
const TAGS = [
  ['FOMC', /FOMC|연준|파월|Powell|\bFed\b|Federal Reserve|금리 ?(인하|인상|동결)|rate (cut|hike)/i],
  ['CPI', /\bCPI\b|소비자물가|inflation|인플레/i],
  ['PPI', /\bPPI\b|생산자물가/i],
  ['고용', /고용|비농업|\bNFP\b|payroll|jobless|실업/i],
  ['해킹', /해킹|hack|exploit|drain|탈취|breach|stolen/i],
  ['AI', /\bAI\b|인공지능|에이전트|agentic/i],
  ['ETF', /\bETF\b/i],
  ['규제', /\bSEC\b|규제|금융위|금감원|regulat|lawsuit|법안/i],
  ['청산', /청산|liquidat/i],
  ['엔캐리', /\bBOJ\b|Bank of Japan|일본은행|엔캐리|carry trade|엔화/i],
  ['나스닥', /나스닥|Nasdaq|S&P ?500|뉴욕증시|Wall Street/i]
];
const CRYPTO = /비트코인|가상자산|암호화폐|코인|bitcoin|\bBTC\b|crypto|이더리움|ethereum|stablecoin|스테이블/i;
const decode = (t) => t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).trim();
function parseRss(xml, fallbackSource) {
  const out = [];
  for (const m of xml.matchAll(/<item\b[\s\S]*?<\/item>/g)) {
    const it = m[0];
    const pick = (tag) => { const r = it.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`)); return r ? decode(r[1]) : ''; };
    let title = pick('title'), source = pick('source') || fallbackSource;
    if (pick('source') && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
    const link = pick('link'), time = Date.parse(pick('pubDate'));
    if (title && /^https:\/\//.test(link) && time) out.push({ title, link, source, time });
  }
  return out;
}
async function headlines() {
  const gn = (q, lang) => `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:1d')}` + (lang === 'ko' ? '&hl=ko&gl=KR&ceid=KR:ko' : '&hl=en-US&gl=US&ceid=US:en');
  const feeds = [
    [gn('비트코인 OR 가상자산 OR 암호화폐', 'ko'), 'Google 뉴스'],
    [gn('FOMC OR 연준 OR CPI OR PPI OR 엔캐리 OR 나스닥', 'ko'), 'Google 뉴스'],
    [gn('bitcoin OR crypto hack OR crypto ETF', 'en'), 'Google News'],
    ['https://www.coindesk.com/arc/outboundfeeds/rss/', 'CoinDesk'],
    ['https://cointelegraph.com/rss', 'Cointelegraph']
  ];
  const all = [];
  for (const [url, src] of feeds) {
    const xml = await attempt('news ' + src, () => get(url, { Accept: 'application/rss+xml,application/xml,text/xml,*/*' }, 'text'));
    if (xml) all.push(...parseRss(xml, src));
  }
  const cutoff = Date.now() - 36 * 3600e3, seen = new Set(), items = [];
  for (const n of all.sort((a, b) => b.time - a.time)) {
    if (n.time < cutoff) continue;
    const key = n.title.toLowerCase().replace(/[^a-z0-9가-힣]/g, '').slice(0, 40);
    if (seen.has(key)) continue;
    const tags = TAGS.filter(([, re]) => re.test(n.title)).map(([t]) => t);
    if (!tags.length && !CRYPTO.test(n.title)) continue;
    seen.add(key);
    items.push({ title: n.title, link: n.link, source: n.source, time: new Date(n.time).toISOString(), tags });
    if (items.length >= 60) break;
  }
  return items;
}

// ---- main ----
const prev = await previous();
const [nq, vix, usdkrw, usdjpy, dxy, us10, jp10, fgc, fgs, candles, usdt, gold, eth, usdtSpark] = await Promise.all([
  attempt('nq', () => yahoo('NQ=F')),
  attempt('vix', () => yahoo('^VIX')),
  attempt('usdkrw', () => yahoo('KRW=X')),
  attempt('usdjpy', () => yahoo('JPY=X')),
  attempt('dxy', () => yahoo('DX-Y.NYB')),
  attempt('us10y', () => yahoo('^TNX')),
  attempt('jp10y', () => jgb10()),
  attempt('fgCrypto', () => fgCrypto()),
  attempt('fgStock', () => fgStock()),
  attempt('okxCandles', () => okxCandles()),
  attempt('usdtkrw', () => upbitUsdt()),
  attempt('gold', () => yahoo('GC=F')),
  attempt('eth', () => okxDaily('ETH-USDT-SWAP')),
  attempt('usdtSpark', () => upbitDaily('KRW-USDT'))
]);

const m = {
  updatedAt: new Date().toISOString(),
  nq: slim(nq) ?? prev.nq,
  vix: slim(vix) ?? prev.vix,
  usdkrw: usdkrw ? { ...slim(usdkrw), spark: spark(usdkrw) } : prev.usdkrw,
  usdjpy: usdjpy ? { ...slim(usdjpy), d5: usdjpy.d5, d20: usdjpy.d20, spark: spark(usdjpy) } : prev.usdjpy,
  gold: gold ? { ...slim(gold), spark: spark(gold) } : prev.gold,
  eth: eth ?? prev.eth,
  dxy: slim(dxy) ?? prev.dxy,
  usdtkrw: usdt ? { ...usdt, spark: usdtSpark ?? prev.usdtkrw?.spark } : prev.usdtkrw,
  fgCrypto: fgc ?? prev.fgCrypto,
  fgStock: fgs ?? prev.fgStock,
  btcCandles: candles ?? prev.btcCandles,
  us10y: us10 ? slim(us10) : prev.us10y,
  ...(await sheetExtras(prev))
};
m.jpykrw100 = m.usdkrw && m.usdjpy
  ? { spark: usdkrw && usdjpy ? (() => { const j = new Map(usdjpy.series); return usdkrw.series.filter(([d]) => j.has(d)).slice(-30).map(([d, k]) => round((k / j.get(d)) * 100, 2)); })() : prev.jpykrw100?.spark,
      price: round((m.usdkrw.price / m.usdjpy.price) * 100, 2),
      changePct: m.usdkrw.prevClose && m.usdjpy.prevClose ? round(((m.usdkrw.price / m.usdjpy.price) / (m.usdkrw.prevClose / m.usdjpy.prevClose) - 1) * 100, 3) : null }
  : prev.jpykrw100;

// US–Japan 10Y spread, now vs ~1 month ago
let spread = prev.spread;
if (us10 && jp10 && jp10.length) {
  const today = new Date().toISOString().slice(0, 10);
  const monthAgo = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const usNow = us10.price, jpNow = onOrBefore(jp10, today);
  const usThen = onOrBefore(us10.series, monthAgo), jpThen = onOrBefore(jp10, monthAgo);
  if (usNow != null && jpNow != null) {
    spread = { us10y: round(usNow, 3), jp10y: jpNow, jpDate: jp10.at(-1)[0], now: round(usNow - jpNow, 3),
      monthAgo: usThen != null && jpThen != null ? round(usThen - jpThen, 3) : null };
    spread.change = spread.monthAgo != null ? round(spread.now - spread.monthAgo, 3) : null;
  }
}
m.spread = spread;

// Yen carry unwind check (same thresholds as the morning briefing)
{
  const uj = m.usdjpy?.price ?? null, d5 = m.usdjpy?.d5 ?? null, d20 = m.usdjpy?.d20 ?? null;
  const sc = m.spread?.change ?? null, vx = m.vix?.price ?? null;
  const lv = (cond3, cond2, cond1) => (cond3 ? 3 : cond2 ? 2 : cond1 ? 1 : 0);
  const checks = [
    { label: '달러/엔 가격대', value: uj, rule: '148 / 145 / 142', lvl: uj == null ? 0 : lv(uj <= 142, uj <= 145, uj <= 148) },
    { label: '엔 강세 속도 (5일)', value: d5 == null ? null : `${d5.toFixed(2)}%`, rule: '-2% / -4%', lvl: d5 == null ? 0 : lv(false, d5 <= -4, d5 <= -2) },
    { label: '엔 강세 누적 (20일)', value: d20 == null ? null : `${d20.toFixed(2)}%`, rule: '-3% / -6%', lvl: d20 == null ? 0 : lv(false, d20 <= -6, d20 <= -3) },
    { label: '미·일 10년물 금리차 (1개월)', value: sc == null ? null : `${sc >= 0 ? '+' : ''}${sc.toFixed(2)}%p`, rule: '-0.3 / -0.5', lvl: sc == null ? 0 : lv(false, sc <= -0.5, sc <= -0.3) },
    { label: 'VIX 동반 급등', value: vx, rule: '25 / 30', lvl: vx == null ? 0 : lv(false, vx >= 30, vx >= 25) }
  ];
  const score = checks.reduce((a, c) => a + c.lvl, 0);
  const level = score >= 5 ? 3 : score >= 3 ? 2 : score >= 1 ? 1 : 0;
  m.carry = { usdjpy: uj, score, level, levelName: ['안전', '주의', '경고', '위험'][level], checks };
}
// ---- extra signal inputs (derivatives positioning, demand premiums, macro trends, implied vol) ----
async function rubik(path) {
  const d = await get(`https://www.okx.com/api/v5/rubik/stat/${path}`);
  if (d.code && d.code !== '0') throw new Error('okx rubik ' + d.code + ' ' + (d.msg || ''));
  return d.data; // newest first
}
const sig = { ...(prev.signals || {}) };
await Promise.all([
  attempt('oi', async () => {
    const h = await rubik('contracts/open-interest-volume?ccy=BTC&period=1H');
    const dly = await rubik('contracts/open-interest-volume?ccy=BTC&period=1D');
    const pct = (a, b) => (a && b ? round((a / b - 1) * 100, 2) : null);
    sig.oiChg = { '1d': pct(+h[0][1], +(h[24] || h.at(-1))[1]), '1w': pct(+dly[0][1], +(dly[7] || dly.at(-1))[1]), '1m': pct(+dly[0][1], +(dly[30] || dly.at(-1))[1]) };
  }),
  attempt('longShort', async () => { const d = await rubik('contracts/long-short-account-ratio?ccy=BTC&period=1H'); sig.ls = round(+d[0][1], 3); }),
  attempt('taker', async () => {
    const d = await rubik('taker-volume?ccy=BTC&instType=CONTRACTS&period=1H');
    const last = d.slice(0, 24); const sell = last.reduce((a, r) => a + +r[1], 0), buy = last.reduce((a, r) => a + +r[2], 0);
    sig.taker = sell ? round(buy / sell, 3) : null;
  }),
  attempt('dvol', async () => {
    const end = Date.now(), start = end - 2 * 864e5;
    const d = await get(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${start}&end_timestamp=${end}&resolution=3600`);
    const rows = d.result.data; sig.dvol = round(rows.at(-1)[4], 2);
  }),
  attempt('premiums', async () => {
    const okx = await get('https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT');
    const okxPx = +okx.data[0].last;
    const cb = await attempt('coinbase', () => get('https://api.exchange.coinbase.com/products/BTC-USD/ticker'));
    if (cb && cb.price) sig.cbPrem = round((+cb.price / okxPx - 1) * 100, 4);
    const up = await attempt('upbitBtc', () => get('https://api.upbit.com/v1/ticker?markets=KRW-BTC'));
    if (up && up[0] && m.usdkrw?.price) sig.kimchi = round((up[0].trade_price / (okxPx * m.usdkrw.price) - 1) * 100, 3);
  })
]);
if (nq && nq.series.length > 25) {
  const cls = nq.series.map((x) => x[1]); const k = 2 / 21; let e = cls[0]; for (const c of cls) e = c * k + e * (1 - k);
  sig.nq = { above: nq.price > e, chg5: nq.d5 };
}
if (dxy) sig.dxy20 = dxy.d20;
if (us10 && us10.series.length > 21) sig.rates20 = round(us10.price - us10.series.at(-21)[1], 3);
sig.updatedAt = new Date().toISOString();
m.signals = sig;

m.errors = errors;

await fs.mkdir('site/data', { recursive: true });
const newsItems = await attempt('news', () => headlines());
const prevNews = await attempt('prevNews', async () => get(`${(process.env.SITE_URL || '').replace(/\/$/, '')}/data/news.json?t=${Date.now()}`));
await fs.writeFile('site/data/news.json', JSON.stringify({ updatedAt: new Date().toISOString(), items: newsItems && newsItems.length ? newsItems : (prevNews?.items || []) }));
await fs.writeFile(OUT, JSON.stringify(m));
console.log(`wrote ${OUT}`, errors.length ? `with ${errors.length} source error(s):\n  ${errors.join('\n  ')}` : 'with all sources OK');
