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
const slim = (q) => (q ? { price: q.price, prevClose: q.prevClose, changePct: q.changePct, time: q.time } : undefined);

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
  const bars = { '1H': '1H', '4H': '4H', '1D': '1Dutc', '1W': '1Wutc' };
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

// ---- main ----
const prev = await previous();
const [nq, vix, usdkrw, usdjpy, dxy, us10, jp10, fgc, fgs, candles, usdt] = await Promise.all([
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
  attempt('usdtkrw', () => upbitUsdt())
]);

const m = {
  updatedAt: new Date().toISOString(),
  nq: slim(nq) ?? prev.nq,
  vix: slim(vix) ?? prev.vix,
  usdkrw: slim(usdkrw) ?? prev.usdkrw,
  usdjpy: usdjpy ? { ...slim(usdjpy), d5: usdjpy.d5, d20: usdjpy.d20 } : prev.usdjpy,
  dxy: slim(dxy) ?? prev.dxy,
  usdtkrw: usdt ?? prev.usdtkrw,
  fgCrypto: fgc ?? prev.fgCrypto,
  fgStock: fgs ?? prev.fgStock,
  btcCandles: candles ?? prev.btcCandles
};
m.jpykrw100 = m.usdkrw && m.usdjpy
  ? { price: round((m.usdkrw.price / m.usdjpy.price) * 100, 2),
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
m.errors = errors;

await fs.mkdir('site/data', { recursive: true });
await fs.writeFile(OUT, JSON.stringify(m));
console.log(`wrote ${OUT}`, errors.length ? `with ${errors.length} source error(s):\n  ${errors.join('\n  ')}` : 'with all sources OK');
