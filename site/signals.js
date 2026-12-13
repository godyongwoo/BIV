/* BIV signal engine — shared by the website (window.BIVSignals) and the backtest (require).
   Pure functions only: every input is passed in, nothing is fetched here.
   Candle rows are [timeSec, open, high, low, close]. */
(function (root) {
  'use strict';

  const LEVELS = [1, 2, 3, 4, 5, 10];
  const MMR = 0.004;

  // ---------- math ----------
  function ema(arr, n) {
    const k = 2 / (n + 1); let e = arr[0];
    return arr.map((v, i) => (i ? (e = v * k + e * (1 - k)) : e));
  }
  function rsi(cl, n = 14) {
    if (cl.length <= n + 1) return 50;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = cl[i] - cl[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= n; l /= n;
    for (let i = n + 1; i < cl.length; i++) {
      const d = cl[i] - cl[i - 1];
      g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    }
    return l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  function atrPct(rows, n = 14) {
    const tr = [];
    for (let i = Math.max(1, rows.length - n); i < rows.length; i++) {
      const r = rows[i], pc = rows[i - 1][4];
      tr.push(Math.max(r[2] - r[3], Math.abs(r[2] - pc), Math.abs(r[3] - pc)));
    }
    return tr.reduce((a, b) => a + b, 0) / tr.length / rows[rows.length - 1][4];
  }
  // Percentile (0–100) of today's Bollinger band width within the last `look` bars. Low = squeeze.
  function bbSqueeze(cl, n = 20, look = 120) {
    if (cl.length < n + look) return null;
    const widths = [];
    for (let end = cl.length - look; end <= cl.length; end++) {
      const w = cl.slice(end - n, end), m = w.reduce((a, b) => a + b, 0) / n;
      const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / n);
      widths.push((4 * sd) / m);
    }
    const cur = widths[widths.length - 1];
    return (widths.filter((x) => x <= cur).length / widths.length) * 100;
  }

  // ---------- calendar ----------
  // Deribit monthly options expire on the last Friday of the month, 08:00 UTC.
  function nextOptionsExpiry(fromMs) {
    const d = new Date(fromMs);
    for (let k = 0; k < 3; k++) {
      const y = d.getUTCFullYear(), m = d.getUTCMonth() + k;
      const last = new Date(Date.UTC(y, m + 1, 0, 8));
      while (last.getUTCDay() !== 5) last.setUTCDate(last.getUTCDate() - 1);
      if (last.getTime() > fromMs) return last.getTime();
    }
    return null;
  }
  function touchesWeekend(fromMs, hours) {
    for (let t = fromMs; t <= fromMs + hours * 3600e3; t += 3 * 3600e3) {
      const wd = new Date(t + 9 * 3600e3).getUTCDay(); // KST weekday
      if (wd === 0 || wd === 6) return true;
    }
    return false;
  }

  // ---------- horizons & factors ----------
  const HORIZONS = {
    '1d': { label: '1일', bars: '4H', fast: 20, slow: 50, back: 6, ret: 1, days: 1, volBars: 6, retLabel: '24시간' },
    '1w': { label: '1주', bars: '1D', fast: 20, slow: 50, back: 7, ret: 3, days: 7, volBars: 7, retLabel: '7일' },
    '1m': { label: '1개월', bars: '1W', fast: 10, slow: 20, back: 4, ret: 6, days: 30, volBars: 4, retLabel: '4주' }
  };
  const FACTORS = {
    trend: { name: '추세 (EMA)', group: '가격', on: ['1d', '1w', '1m'] },
    pos: { name: '가격 위치', group: '가격', on: ['1d', '1w', '1m'] },
    rsi: { name: 'RSI', group: '가격', on: ['1d', '1w', '1m'] },
    ret: { name: '기간 수익률', group: '가격', on: ['1d', '1w', '1m'] },
    oi: { name: '미결제약정 + 가격', group: '선물 포지션', on: ['1d', '1w', '1m'] },
    funding: { name: '펀딩비', group: '선물 포지션', on: ['1d', '1w'] },
    ls: { name: '롱/숏 계정 쏠림', group: '선물 포지션', on: ['1d', '1w'] },
    taker: { name: '테이커 매수/매도', group: '선물 포지션', on: ['1d'] },
    cbprem: { name: '코인베이스 프리미엄', group: '수요', on: ['1d', '1w'] },
    kimchi: { name: '김치 프리미엄', group: '수요', on: ['1w'] },
    nq: { name: '나스닥 추세', group: '거시', on: ['1d', '1w'] },
    dxy: { name: '달러 인덱스', group: '거시', on: ['1w', '1m'] },
    rates: { name: '미 10년물 금리', group: '거시', on: ['1w', '1m'] },
    fg: { name: '코인 공포탐욕', group: '심리', on: ['1w', '1m'] }
  };
  const sgn = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
  const fmtPct = (x, d = 1) => (x >= 0 ? '+' : '') + x.toFixed(d) + '%';

  /**
   * rows: candles for the horizon's bar size (oldest first).
   * ctx: { now, price?, funding, fg, oiChg:{1d,1w,1m}, ls, taker, cbPrem, kimchi, nq:{above,chg5},
   *        dxy20, rates20, dvol, vix, carry, eventSoon:{1d,1w,1m}|null }  — any field may be null.
   * weights: { [hKey]: { [factorId]: number } } from the backtest (default 1).
   */
  function evaluate(hKey, rows, ctx, weights) {
    const h = HORIZONS[hKey];
    if (!rows || rows.length < h.slow + 5) return null;
    ctx = ctx || {};
    const cl = rows.map((r) => r[4]);
    if (ctx.price != null) cl[cl.length - 1] = ctx.price;
    const price = cl[cl.length - 1];
    const ef = ema(cl, h.fast), es = ema(cl, h.slow);
    const f = ef[ef.length - 1], s = es[es.length - 1];
    const r = rsi(cl);
    const ret = (price / cl[cl.length - 1 - h.back] - 1) * 100;
    const W = (weights && weights[hKey]) || {};
    const parts = [];
    const add = (id, pts, label) => {
      if (!FACTORS[id].on.includes(hKey) || pts == null) return;
      const w = W[id] == null ? 1 : W[id];
      parts.push({ id, group: FACTORS[id].group, label, pts, w });
    };

    add('trend', f > s ? 1 : -1, `EMA${h.fast} ${f > s ? '>' : '<'} EMA${h.slow}`);
    add('pos', price > f ? 1 : -1, `가격이 EMA${h.fast} ${price > f ? '위' : '아래'}`);
    add('rsi', r >= 70 || r <= 30 ? 0 : r > 55 ? 1 : r < 45 ? -1 : 0, `RSI ${r.toFixed(0)}${r >= 70 ? ' 과열' : r <= 30 ? ' 과매도' : ''}`);
    add('ret', ret > h.ret ? 1 : ret < -h.ret ? -1 : 0, `${h.retLabel} 수익률 ${fmtPct(ret)}`);

    const oi = ctx.oiChg && ctx.oiChg[hKey];
    if (oi != null) {
      const pts = oi > 2 ? sgn(ret) : 0;
      add('oi', pts, `미결제약정 ${fmtPct(oi)}${pts > 0 ? ' · 신규 롱 유입' : pts < 0 ? ' · 신규 숏 유입' : oi < -2 ? ' · 포지션 정리' : ''}`);
    }
    if (ctx.funding != null) {
      const fr = ctx.funding * 100;
      add('funding', fr > 0.03 ? -1 : fr < -0.01 ? 1 : 0, `펀딩비 ${fr >= 0 ? '+' : ''}${fr.toFixed(4)}%${fr > 0.03 ? ' 롱 과열' : fr < -0.01 ? ' 숏 과열' : ''}`);
    }
    if (ctx.ls != null) add('ls', ctx.ls > 2.5 ? -1 : ctx.ls < 1 ? 1 : 0, `롱/숏 계정 비율 ${ctx.ls.toFixed(2)}${ctx.ls > 2.5 ? ' 롱 쏠림' : ctx.ls < 1 ? ' 숏 쏠림' : ''}`);
    if (ctx.taker != null) add('taker', ctx.taker > 1.1 ? 1 : ctx.taker < 0.9 ? -1 : 0, `테이커 매수/매도 ${ctx.taker.toFixed(2)}`);
    if (ctx.cbPrem != null) add('cbprem', ctx.cbPrem > 0.05 ? 1 : ctx.cbPrem < -0.05 ? -1 : 0, `코인베이스 프리미엄 ${fmtPct(ctx.cbPrem, 3)}`);
    if (ctx.kimchi != null) add('kimchi', ctx.kimchi > 3 ? -1 : ctx.kimchi < -1 ? 1 : 0, `김치 프리미엄 ${fmtPct(ctx.kimchi, 2)}${ctx.kimchi > 3 ? ' 국내 과열' : ''}`);
    if (ctx.nq && ctx.nq.above != null && ctx.nq.chg5 != null) {
      const pts = ctx.nq.above && ctx.nq.chg5 > 0 ? 1 : !ctx.nq.above && ctx.nq.chg5 < 0 ? -1 : 0;
      add('nq', pts, `나스닥 ${ctx.nq.above ? '20일선 위' : '20일선 아래'} · 5일 ${fmtPct(ctx.nq.chg5)}`);
    }
    if (ctx.dxy20 != null) add('dxy', ctx.dxy20 > 1.5 ? -1 : ctx.dxy20 < -1.5 ? 1 : 0, `달러 인덱스 20일 ${fmtPct(ctx.dxy20)}`);
    if (ctx.rates20 != null) add('rates', ctx.rates20 > 0.25 ? -1 : ctx.rates20 < -0.25 ? 1 : 0, `미 10년물 20일 ${ctx.rates20 >= 0 ? '+' : ''}${ctx.rates20.toFixed(2)}%p`);
    if (ctx.fg != null) add('fg', ctx.fg <= 20 ? 1 : ctx.fg >= 80 ? -1 : 0, `코인 공포탐욕 ${Math.round(ctx.fg)}${ctx.fg <= 20 ? ' 극단적 공포(역발상)' : ctx.fg >= 80 ? ' 극단적 탐욕(역발상)' : ''}`);

    const maxScore = parts.reduce((a, p) => a + p.w, 0) || 1;
    const score = parts.reduce((a, p) => a + p.pts * p.w, 0);
    const ratio = score / maxScore;
    const dir = ratio >= 0.18 ? 1 : ratio <= -0.18 ? -1 : 0;
    const strong = Math.abs(ratio) >= 0.35;
    const bias = dir === 0 ? '중립' : dir > 0 ? (strong ? '롱 우세' : '약한 롱') : (strong ? '숏 우세' : '약한 숏');

    // ---- leverage cap: survive a 2× expected adverse move before isolated liquidation ----
    const atrH = atrPct(rows) * Math.sqrt(h.volBars);
    const dvolH = ctx.dvol != null ? (ctx.dvol / 100) * Math.sqrt(h.days / 365) : null;
    const volH = Math.max(atrH, dvolH || 0);
    const raw = 1 / (2 * volH + MMR);
    let idx = LEVELS.reduce((best, L, i) => (L <= raw ? i : best), 0);
    const capLev = LEVELS[idx];
    if (dir === 0) idx = 0; else if (!strong) idx = Math.max(0, idx - 2);
    const notes = [];
    const down = (why) => { if (idx > 0) idx -= 1; notes.push(why); };
    const now = ctx.now || Date.now();
    if (ctx.eventSoon && ctx.eventSoon[hKey]) down('중요 일정: ' + ctx.eventSoon[hKey]);
    if (ctx.vix != null && ctx.vix >= 25) down('VIX ' + ctx.vix.toFixed(1) + ' 불안 구간');
    if (ctx.carry != null && ctx.carry >= 2) down('엔캐리 청산 경고 이상');
    const exp = nextOptionsExpiry(now);
    if (hKey !== '1m' && exp && exp - now <= h.days * 864e5) down('옵션 만기 ' + new Date(exp + 9 * 3600e3).toISOString().slice(5, 10).replace('-', '/') + ' 17:00');
    if (hKey === '1d' && touchesWeekend(now, 24)) down('주말 유동성 감소');
    const sq = bbSqueeze(cl);
    if (sq != null && sq <= 10) down('변동성 압축 (큰 움직임 임박 가능)');

    return { hKey, label: h.label, score, maxScore, ratio, dir, strong, bias, lev: LEVELS[idx], capLev, parts, notes, volH, atrH, dvolH, squeeze: sq };
  }

  const api = { LEVELS, MMR, HORIZONS, FACTORS, ema, rsi, atrPct, bbSqueeze, nextOptionsExpiry, touchesWeekend, evaluate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.BIVSignals = api;
})(typeof self !== 'undefined' ? self : this);
