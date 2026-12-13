// BIV backtest — replays the live signal rules (site/signals.js) over ~2.5 years of daily history.
// Weights for each condition are fitted on the first 70% of days and the hit rate is reported
// on the last 30% only (out-of-sample), next to a "always long" baseline for comparison.
// Output: site/data/backtest.json (read by the 매매 분석 tab).
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../site/signals.js');

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36', Accept: 'application/json,*/*' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(25000) });
      if (r.status === 429) { await sleep(2000 * (i + 1)); continue; }
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) { if (i === tries - 1) throw e; await sleep(1000 * (i + 1)); }
  }
}
const day = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
const notes = [];
async function soft(name, fn) { try { return await fn(); } catch (e) { notes.push(`${name}: ${e.message}`); console.log('WARN', name, e.message); return null; } }

// ---------- history fetchers ----------
async function okxHistory(instId, bar, maxBars) {
  const out = []; let after = '';
  while (out.length < maxBars) {
    const d = await get(`https://www.okx.com/api/v5/market/history-candles?instId=${instId}&bar=${bar}&limit=100${after ? '&after=' + after : ''}`);
    if (!d.data || !d.data.length) break;
    out.push(...d.data); after = d.data.at(-1)[0]; await sleep(120);
  }
  const seen = new Set();
  return out.map((c) => [+c[0] / 1000, +c[1], +c[2], +c[3], +c[4]]).filter((r) => !seen.has(r[0]) && seen.add(r[0])).sort((a, b) => a[0] - b[0]);
}
async function yahooDaily(sym) {
  const d = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5y&interval=1d`);
  const r = d.chart.result[0]; const c = r.indicators.quote[0].close;
  return r.timestamp.map((t, i) => [day(t), c[i]]).filter((x) => x[1] != null);
}
async function fearGreed() {
  const d = await get('https://api.alternative.me/fng/?limit=0&format=json');
  return new Map(d.data.map((x) => [day(+x.timestamp), +x.value]));
}
async function dvolDaily(fromMs) {
  const map = new Map(); let end = Date.now();
  for (let k = 0; k < 6 && end > fromMs; k++) {
    const d = await get(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${fromMs}&end_timestamp=${end}&resolution=1D`);
    const rows = d.result.data; if (!rows.length) break;
    rows.forEach((r) => map.set(day(r[0] / 1000), r[4]));
    if (!d.result.continuation) break; end = d.result.continuation; await sleep(200);
  }
  return map;
}
async function coinbaseDaily(fromSec) {
  const map = new Map();
  for (let end = Math.floor(Date.now() / 1000); end > fromSec; end -= 300 * 86400) {
    const start = Math.max(fromSec, end - 299 * 86400);
    const d = await get(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`);
    d.forEach((c) => map.set(day(c[0]), c[4])); await sleep(250);
  }
  return map;
}
async function upbitDaily(market, count) {
  const map = new Map(); let to = '';
  while (map.size < count) {
    const d = await get(`https://api.upbit.com/v1/candles/days?market=${market}&count=200${to ? '&to=' + encodeURIComponent(to) : ''}`);
    if (!d.length) break;
    d.forEach((c) => map.set(c.candle_date_time_utc.slice(0, 10), c.trade_price));
    to = d.at(-1).candle_date_time_utc.replace('T', ' '); await sleep(150);
  }
  return map;
}
const ffill = (series) => { const m = new Map(); series.forEach(([d, v]) => m.set(d, v)); return m; };
function lookupBack(sortedDates, map, date) { // last value on/before date
  let lo = 0, hi = sortedDates.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (sortedDates[mid] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans < 0 ? null : { idx: ans, v: map.get(sortedDates[ans]) };
}

// ---------- load ----------
const DAYS = 1000;
const t0 = Date.now();
const D = await okxHistory('BTC-USDT-SWAP', '1Dutc', DAYS + 120);
const H4 = await okxHistory('BTC-USDT-SWAP', '4H', (DAYS + 30) * 6);
const SPOT = new Map((await soft('okxSpot', () => okxHistory('BTC-USDT', '1Dutc', DAYS + 60)) || []).map((r) => [day(r[0]), r[4]]));
const fromSec = D[0][0];
const [FG, DVOL, CB, UPBIT, DXY, TNX, NQ, VIX, KRW] = await Promise.all([
  soft('fearGreed', fearGreed), soft('dvol', () => dvolDaily(fromSec * 1000)), soft('coinbase', () => coinbaseDaily(fromSec)),
  soft('upbit', () => upbitDaily('KRW-BTC', DAYS + 60)), soft('dxy', () => yahooDaily('DX-Y.NYB')), soft('tnx', () => yahooDaily('^TNX')),
  soft('nq', () => yahooDaily('NQ=F')), soft('vix', () => yahooDaily('^VIX')), soft('usdkrw', () => yahooDaily('KRW=X'))
]);
console.log(`loaded D=${D.length} 4H=${H4.length} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

// weekly bars (Monday 00:00 UTC) from daily
const W = [];
for (const r of D) {
  const dt = new Date(r[0] * 1000), wd = (dt.getUTCDay() + 6) % 7, wk = r[0] - wd * 86400;
  const last = W[W.length - 1];
  if (!last || last[0] !== wk) W.push([wk, r[1], r[2], r[3], r[4]]);
  else { last[2] = Math.max(last[2], r[2]); last[3] = Math.min(last[3], r[3]); last[4] = r[4]; }
}
const macro = (series) => series ? { dates: series.map((x) => x[0]), map: ffill(series), vals: series.map((x) => x[1]) } : null;
const mDXY = macro(DXY), mTNX = macro(TNX), mNQ = macro(NQ), mVIX = macro(VIX), mKRW = macro(KRW);
function ctxFor(date, asOfMs) {
  const ctx = { now: asOfMs };
  if (FG && FG.has(date)) ctx.fg = FG.get(date);
  if (DVOL && DVOL.has(date)) ctx.dvol = DVOL.get(date);
  const v = mVIX && lookupBack(mVIX.dates, mVIX.map, date); if (v) ctx.vix = v.v;
  const dx = mDXY && lookupBack(mDXY.dates, mDXY.map, date); if (dx && dx.idx >= 20) ctx.dxy20 = (dx.v / mDXY.vals[dx.idx - 20] - 1) * 100;
  const tn = mTNX && lookupBack(mTNX.dates, mTNX.map, date); if (tn && tn.idx >= 20) ctx.rates20 = tn.v - mTNX.vals[tn.idx - 20];
  const nq = mNQ && lookupBack(mNQ.dates, mNQ.map, date);
  if (nq && nq.idx >= 25) { const e = S.ema(mNQ.vals.slice(0, nq.idx + 1), 20).at(-1); ctx.nq = { above: nq.v > e, chg5: (nq.v / mNQ.vals[nq.idx - 5] - 1) * 100 }; }
  if (CB && CB.has(date) && SPOT.has(date)) ctx.cbPrem = (CB.get(date) / SPOT.get(date) - 1) * 100;
  const kr = mKRW && lookupBack(mKRW.dates, mKRW.map, date);
  if (UPBIT && UPBIT.has(date) && SPOT.has(date) && kr) ctx.kimchi = (UPBIT.get(date) / (SPOT.get(date) * kr.v) - 1) * 100;
  return ctx;
}

// ---------- replay ----------
const FWD = { '1d': 1, '1w': 7, '1m': 30 };
const startIdx = Math.max(120, D.length - DAYS);
function replay(weights) {
  const out = { '1d': [], '1w': [], '1m': [] };
  let p4 = 0, pw = 0;
  for (let i = startIdx; i < D.length - 1; i++) {
    const asOf = D[i][0] + 86400, date = day(D[i][0]), close = D[i][4];
    while (p4 < H4.length && H4[p4][0] + 14400 <= asOf) p4++;
    while (pw < W.length && W[pw][0] + 7 * 86400 <= asOf) pw++;
    const ctx = ctxFor(date, asOf * 1000);
    const rowsBy = { '1d': H4.slice(Math.max(0, p4 - 300), p4), '1w': D.slice(Math.max(0, i - 299), i + 1), '1m': W.slice(Math.max(0, pw - 150), pw) };
    for (const hk of ['1d', '1w', '1m']) {
      const n = FWD[hk]; if (i + n >= D.length) continue;
      const sg = S.evaluate(hk, rowsBy[hk], { ...ctx, price: rowsBy[hk].length ? rowsBy[hk].at(-1)[4] : null }, weights);
      if (!sg) continue;
      let lo = Infinity, hi = -Infinity;
      for (let k = i + 1; k <= i + n; k++) { lo = Math.min(lo, D[k][3]); hi = Math.max(hi, D[k][2]); }
      out[hk].push({ date, dir: sg.dir, strong: sg.strong, lev: sg.lev, fwd: D[i + n][4] / close - 1, downMove: (close - lo) / close, upMove: (hi - close) / close, parts: sg.parts.map((p) => [p.id, p.pts]) });
    }
  }
  return out;
}
function metrics(recs) {
  const sig = recs.filter((r) => r.dir !== 0);
  const hits = sig.filter((r) => Math.sign(r.fwd) === r.dir).length;
  const liq = sig.filter((r) => (r.dir > 0 ? r.downMove : r.upMove) >= 1 / r.lev - S.MMR).length;
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const pct = (x, d = 1) => (x == null ? null : Math.round(x * 1000 * 10 ** (d - 1)) / (10 * 10 ** (d - 1)));
  const strong = sig.filter((r) => r.strong);
  return {
    days: recs.length, signals: sig.length, coverage: pct(sig.length / (recs.length || 1)),
    hitRate: sig.length ? pct(hits / sig.length) : null,
    strongHitRate: strong.length ? pct(strong.filter((r) => Math.sign(r.fwd) === r.dir).length / strong.length) : null, strongSignals: strong.length,
    baselineLong: pct(recs.filter((r) => r.fwd > 0).length / (recs.length || 1)),
    baselineBest: pct(Math.max(recs.filter((r) => r.fwd > 0).length, recs.filter((r) => r.fwd <= 0).length) / (recs.length || 1)),
    liqRate: sig.length ? pct(liq / sig.length, 2) : null,
    avgFwdLong: pct(avg(sig.filter((r) => r.dir > 0).map((r) => r.fwd)), 2), avgFwdShort: pct(avg(sig.filter((r) => r.dir < 0).map((r) => r.fwd)), 2),
    levMix: Object.fromEntries(S.LEVELS.map((L) => [L + 'x', sig.filter((r) => r.lev === L).length]))
  };
}

const pass1 = replay(null);
const allDates = pass1['1w'].map((r) => r.date);
const trainTo = allDates[Math.floor(allDates.length * 0.7)];
const NOT_TESTED = ['funding', 'oi', 'ls', 'taker'];
const weights = {}, factors = {};
for (const hk of ['1d', '1w', '1m']) {
  weights[hk] = {}; factors[hk] = {};
  for (const [id, f] of Object.entries(S.FACTORS)) {
    if (!f.on.includes(hk)) continue;
    if (NOT_TESTED.includes(id)) { weights[hk][id] = 0.5; factors[hk][id] = { tested: false, weight: 0.5 }; continue; }
    let n = 0, hit = 0;
    for (const r of pass1[hk]) {
      if (r.date > trainTo) continue;
      const p = r.parts.find((x) => x[0] === id); if (!p || p[1] === 0) continue;
      n++; if (Math.sign(r.fwd) === p[1]) hit++;
    }
    const rate = n ? hit / n : null;
    const w = n < 60 ? 0.5 : rate >= 0.53 ? 1 : rate >= 0.5 ? 0.5 : 0;
    weights[hk][id] = w; factors[hk][id] = { tested: true, n, hitRate: rate == null ? null : Math.round(rate * 1000) / 10, weight: w };
  }
}
const pass2 = replay(weights);
const horizons = {};
for (const hk of ['1d', '1w', '1m']) {
  const test2 = pass2[hk].filter((r) => r.date > trainTo), test1 = pass1[hk].filter((r) => r.date > trainTo);
  horizons[hk] = { test: metrics(test2), unweighted: metrics(test1), train: metrics(pass2[hk].filter((r) => r.date <= trainTo)) };
  const t = horizons[hk].test; t.edge = t.hitRate != null && t.baselineBest != null ? Math.round((t.hitRate - t.baselineBest) * 10) / 10 : null;
  t.reliability = t.edge == null ? null : t.edge >= 5 ? '높음' : t.edge >= 2 ? '보통' : '낮음';
}
const result = {
  updatedAt: new Date().toISOString(), from: allDates[0], trainTo, to: allDates.at(-1),
  method: '처음 70% 기간으로 조건별 가중치를 정하고, 나머지 30% 기간(검증 구간)에서 적중률을 계산',
  notTested: NOT_TESTED, horizons, factors, weights, notes
};
await fs.mkdir('site/data', { recursive: true });
await fs.writeFile('site/data/backtest.json', JSON.stringify(result));
console.log(JSON.stringify({ trainTo, horizons: Object.fromEntries(Object.entries(horizons).map(([k, v]) => [k, v.test])) }, null, 1));
