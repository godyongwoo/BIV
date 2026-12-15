/* BIV 증시 한눈에 — one-page market sheet. Public data only; no exchange account. */
{
  'use strict';

  // ---------- helpers ----------
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    if (props) for (const k in props) {
      if (k === 'class') n.className = props[k];
      else if (k === 'style') n.style.cssText = props[k];
      else n.setAttribute(k, props[k]);
    }
    for (const c of kids) if (c != null) n.append(c instanceof Node ? c : String(c));
    return n;
  };
  const num = (v) => { const x = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(x) ? x : null; };
  const fmt = (x, d = 0) => (x == null ? '—' : x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const pct = (x, d = 2) => (x == null ? '—' : (x > 0 ? '+' : '') + x.toFixed(d) + '%');
  const setTxt = (id, t) => { const n = $(id); if (n) n.textContent = t; };
  const tone = (n, x) => { n.classList.remove('pos', 'neg'); if (x > 0) n.classList.add('pos'); else if (x < 0) n.classList.add('neg'); };
  const two = (n) => String(n).padStart(2, '0');
  const krw = (p) => (p == null ? '—' : p >= 1000 ? fmt(p, 0) : p >= 100 ? fmt(p, 1) : p >= 1 ? fmt(p, 2) : fmt(p, 4));
  const tzParts = (tz, d = new Date()) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    .formatToParts(d).map((p) => [p.type, p.value]));
  const kstHm = (d) => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  const hms = (s) => { s = Math.max(0, Math.floor(s)); return Math.floor(s / 3600) + ':' + two(Math.floor((s % 3600) / 60)) + ':' + two(s % 60); };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } }
  };

  // ---------- state ----------
  const live = { btc: null, open24h: null, high24h: null, low24h: null, funding: null, up: {} };
  const conn = { okx: false, upbit: false };
  let market = null, briefing = null, btc15 = null;

  // ---------- clocks, US session, next event ----------
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function session() {
    const p = tzParts('America/New_York');
    const wd = DAYS.indexOf(p.weekday);
    const sec = (+p.hour % 24) * 3600 + +p.minute * 60 + +p.second;
    const H = (h, m = 0) => h * 3600 + m * 60;
    const weekday = wd >= 1 && wd <= 5;
    if (weekday && sec >= H(4) && sec < H(9, 30)) return ['프리마켓', '정규장 개장까지', H(9, 30) - sec];
    if (weekday && sec >= H(9, 30) && sec < H(16)) return ['정규장', '정규장 마감까지', H(16) - sec];
    if (weekday && sec >= H(16) && sec < H(20)) return ['애프터마켓', '애프터 마감까지', H(20) - sec];
    let ahead = 0, d = wd;
    if (!(weekday && sec < H(4))) { do { ahead++; d = (d + 1) % 7; } while (d === 0 || d === 6); }
    return [wd === 0 || wd === 6 ? '주말 휴장' : '장 마감', '정규장 개장까지', ahead * 86400 + H(9, 30) - sec];
  }
  const evTime = (e) => (e && e.date && /^\d\d:\d\d$/.test(e.time || '') ? Date.parse(e.date + 'T' + e.time + ':00+09:00') : null);
  const dayLabel = (date) => {
    const d = new Date(date + 'T12:00:00+09:00');
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '(' + new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', weekday: 'short' }).format(d) + ')';
  };
  function nextEvent() {
    const now = Date.now();
    const list = ((briefing && briefing.events) || []).map((e) => ({ e, t: evTime(e) })).filter((x) => x.t && x.t > now - 15 * 60e3).sort((a, b) => a.t - b.t);
    return list.find((x) => x.e.high) || list[0] || null;
  }
  function tick() {
    const s = tzParts('Asia/Seoul'), n = tzParts('America/New_York');
    setTxt('seoulClock', two(+s.hour % 24) + ':' + s.minute + ':' + s.second);
    setTxt('nyClock', two(+n.hour % 24) + ':' + n.minute);
    const [name, what, left] = session();
    setTxt('sessName', name); setTxt('sessWhat', what); setTxt('sessLeft', hms(left));
    const ne = nextEvent();
    if (ne) {
      setTxt('evWhen', dayLabel(ne.e.date) + ' ' + ne.e.time);
      setTxt('evTitle', String(ne.e.title || ''));
      const d = (ne.t - Date.now()) / 1000;
      setTxt('evLeft', d <= 0 ? '발표 직후' : d < 86400 ? hms(d) + ' 뒤' : Math.floor(d / 86400) + '일 ' + Math.floor((d % 86400) / 3600) + '시간 뒤');
    } else if (briefing) { setTxt('evWhen', '—'); setTxt('evTitle', '예정된 주요 일정이 없어요'); setTxt('evLeft', ''); }
  }

  // ---------- status ----------
  function paintStatus() {
    const s = $('wsStatus'), ok = conn.okx || conn.upbit;
    s.classList.toggle('live', ok); s.classList.toggle('bad', !ok);
    setTxt('wsText', conn.okx && conn.upbit ? '실시간 연결됨' : ok ? '실시간 일부 연결' : '실시간 재연결 중…');
  }

  // ---------- BTC card ----------
  let btcPending = false, btcLast = 0;
  function paintBtc() {
    const now = Date.now();
    if (now - btcLast < 400) { if (!btcPending) { btcPending = true; setTimeout(() => { btcPending = false; paintBtc(); }, 450); } return; }
    btcLast = now;
    const ub = live.up['KRW-BTC'];
    const box = $('btcKrw');
    if (ub) box.replaceChildren(fmt(ub.price / 1e4, 0), el('small', null, '만 원'));
    if (live.btc != null) {
      setTxt('btcUsd', '$' + fmt(live.btc, 0));
      const ch = live.open24h ? (live.btc / live.open24h - 1) * 100 : null;
      const c = $('btcChg'); c.textContent = pct(ch); tone(c, ch);
      setTxt('hi24', '$' + fmt(live.high24h, 0)); setTxt('lo24', '$' + fmt(live.low24h, 0));
      document.title = (ub ? fmt(ub.price / 1e4, 0) + '만 · ' : '') + '$' + fmt(live.btc, 0) + ' · BIV 증시';
    }
    if (live.funding != null) setTxt('funding', (live.funding >= 0 ? '+' : '') + (live.funding * 100).toFixed(4) + '%');
    const fx = market && market.usdkrw && num(market.usdkrw.price);
    if (ub && live.btc != null && fx) { const k = (ub.price / (live.btc * fx) - 1) * 100; const n = $('kimchi'); n.textContent = pct(k); }
    drawCmpSoon();
  }

  // ---------- coins (Upbit KRW) ----------
  const COINS = [['KRW-ETH', '이더리움', 'ETH'], ['KRW-XRP', '리플', 'XRP'], ['KRW-SOL', '솔라나', 'SOL'], ['KRW-DOGE', '도지코인', 'DOGE'], ['KRW-SUI', '수이', 'SUI'], ['KRW-ADA', '에이다', 'ADA']];
  let coinPending = false;
  function paintCoinsSoon() { if (!coinPending) { coinPending = true; setTimeout(() => { coinPending = false; paintCoins(); paintTemps(); paintMacro(); }, 700); } }
  function paintCoins() {
    $('coins').replaceChildren(...COINS.map(([code, name, sym]) => {
      const q = live.up[code];
      const c = el('span', { class: 'c num' }, q ? pct(q.chg) : '—'); if (q) tone(c, q.chg);
      return el('div', { class: 'coin' }, el('span', { class: 'n' }, name, el('small', null, sym)), c, el('span', { class: 'p num' }, q ? krw(q.price) + '원' : '—'));
    }));
  }

  // ---------- market temperature ----------
  const ZONES = [[25, '극단적 공포', 'neg'], [45, '공포', 'neg'], [56, '중립', ''], [76, '탐욕', 'pos'], [101, '극단적 탐욕', 'pos']];
  const zone = (v) => ZONES.find((z) => v < z[0]);
  function fgTile(title, o) {
    const v = o ? num(o.value) : null;
    if (v == null) return el('div', { class: 'temp' }, el('span', { class: 't' }, title), el('span', { class: 'v num' }, '—'), el('span', { class: 's' }, '데이터를 기다리는 중이에요'));
    const z = zone(v);
    return el('div', { class: 'temp' }, el('span', { class: 't' }, title),
      el('span', { class: 'v num' }, String(Math.round(v))), el('span', { class: 'z ' + z[2] }, z[1]),
      el('div', { class: 'gauge' }, el('i', { style: 'left:' + Math.min(100, Math.max(0, v)) + '%' })),
      el('span', { class: 's' }, '어제 ' + (o.prev != null ? Math.round(o.prev) : '—') + ' · 1주 전 ' + (o.weekAgo != null ? Math.round(o.weekAgo) : '—')));
  }
  function paintTemps() {
    const m = market || {};
    const dom = num(m.btcDominance);
    const usdt = live.up['KRW-USDT'] ? live.up['KRW-USDT'].price : (m.usdtkrw ? num(m.usdtkrw.price) : null);
    const fx = m.usdkrw ? num(m.usdkrw.price) : null;
    const prem = usdt != null && fx ? (usdt / fx - 1) * 100 : null;
    const pz = el('span', { class: 'z' }, prem == null ? '' : prem >= 1.5 ? '원화 매수세 강함' : prem <= -0.5 ? '원화 매도세' : '보통');
    if (prem != null) tone(pz, prem >= 1.5 ? 1 : prem <= -0.5 ? -1 : 0);
    $('temps').replaceChildren(
      fgTile('코인 공포탐욕', m.fgCrypto),
      fgTile('미국 주식 공포탐욕 (CNN)', m.fgStock),
      el('div', { class: 'temp' }, el('span', { class: 't' }, 'BTC 도미넌스'), el('span', { class: 'v num' }, dom == null ? '—' : dom.toFixed(2) + '%'), el('span', { class: 's' }, '코인 전체 시가총액 중 BTC 비중')),
      el('div', { class: 'temp' }, el('span', { class: 't' }, '테더 프리미엄'), el('span', { class: 'v num' }, prem == null ? '—' : pct(prem)), pz,
        el('span', { class: 's' }, 'USDT ' + (usdt == null ? '—' : fmt(usdt, 0)) + '원 · 환율 ' + (fx == null ? '—' : fmt(fx, 1))))
    );
  }

  // ---------- indices, rates, FX ----------
  function paintMacro() {
    const m = market || {};
    const ut = live.up['KRW-USDT'];
    const rows = [
      ['나스닥100 선물', 'NQ', m.nq, 2],
      ['S&P500 선물', 'ES', m.es, 2],
      ['VIX', '변동성', m.vix, 2],
      ['미국채 10년', '금리', m.us10y, 3, 'rate'],
      ['달러 인덱스', 'DXY', m.dxy, 2],
      ['금', '온스당 $', m.gold, 1],
      ['WTI 유가', '배럴당 $', m.wti, 2],
      ['달러/원', '원', m.usdkrw, 1],
      ['달러/엔', '엔', m.usdjpy, 2],
      ['테더/원', ut ? '업비트 실시간' : '업비트', ut ? { price: ut.price, changePct: ut.chg } : m.usdtkrw, 0]
    ];
    $('macroList').replaceChildren(...rows.map(([name, sub, q, d, kind]) => {
      const p = q ? num(q.price) : null;
      let ch = q ? num(q.changePct) : null, txt = pct(ch);
      if (kind === 'rate' && p != null && q && num(q.prevClose) != null) { ch = p - q.prevClose; txt = (ch > 0 ? '+' : '') + ch.toFixed(3) + '%p'; }
      const c = el('span', { class: 'c num' }, q ? txt : '—'); tone(c, ch);
      return el('div', { class: 'row' }, el('span', { class: 'nm' }, name, el('small', null, sub)), el('span', { class: 'v num' }, p == null ? '—' : fmt(p, d) + (kind === 'rate' ? '%' : '')), c);
    }));
    if (m.updatedAt) setTxt('macroStamp', kstHm(new Date(m.updatedAt)) + ' KST 갱신 · 약 10분 간격');
  }

  // ---------- BTC-related stocks ----------
  function paintStocks() {
    const list = (market && market.stocks) || [];
    if (!list.length) { $('stocks').replaceChildren(el('p', { class: 'muted small' }, '다음 데이터 갱신(약 10분) 뒤에 표시돼요.')); return; }
    $('stocks').replaceChildren(...list.map((s) => {
      const ch = num(s.changePct);
      const c = el('span', { class: 'c num' }, pct(ch)); tone(c, ch);
      return el('div', { class: 'row' }, el('span', { class: 'nm' }, String(s.name || s.symbol), el('small', null, String(s.symbol))), el('span', { class: 'v num' }, s.price == null ? '—' : '$' + fmt(num(s.price), 2)), c);
    }));
    const t = list.map((s) => Date.parse(s.time || '')).filter(Boolean);
    setTxt('stocksStamp', t.length ? '마지막 체결 ' + kstHm(new Date(Math.max(...t))) + ' KST 기준 · 전일 정규장 종가 대비' : '');
  }

  // ---------- events ----------
  function paintEvents() {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
    const ne = nextEvent();
    const list = ((briefing && briefing.events) || []).filter((e) => !e.date || e.date >= today).slice(0, 7);
    if (!list.length) { $('events').replaceChildren(el('p', { class: 'muted small' }, '예정된 주요 일정이 없어요.')); return; }
    $('events').replaceChildren(...list.map((e) => el('div', { class: 'ev' + (e.high ? ' hi' : '') + (ne && ne.e === e ? ' now' : '') },
      el('div', { class: 'when num' }, el('span', null, e.date ? dayLabel(e.date) : ''), el('b', null, String(e.time || ''))),
      el('div', { class: 'what' }, el('b', null, String(e.title || '')), el('span', null, String(e.note || ''))))));
  }

  // ---------- BTC vs Nasdaq 100 futures, last 24h ----------
  const NS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); return n; };
  async function loadBtc15() {
    try {
      const r = await fetch('https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&bar=15m&limit=100', { cache: 'no-store' });
      const j = await r.json();
      if (!Array.isArray(j.data) || !j.data.length) throw new Error('empty');
      btc15 = j.data.map((c) => [Math.floor(+c[0] / 1000), +c[4]]).reverse();
    } catch {
      const rows = market && market.btcCandles && market.btcCandles['15m'];
      if (rows && rows.length) btc15 = rows.map((r) => [r[0], r[4]]);
    }
    drawCmp();
  }
  function pctSeries(pts, from) {
    const s = pts.filter(([t]) => t >= from);
    if (s.length < 2) return null;
    const base = s[0][1];
    return s.map(([t, v]) => [t, (v / base - 1) * 100]);
  }
  function corr(a, b) {
    const mb = new Map(b.map(([t, v]) => [Math.floor(t / 900), v]));
    const xs = [], ys = [];
    for (let i = 1; i < a.length; i++) {
      const k0 = Math.floor(a[i - 1][0] / 900), k1 = Math.floor(a[i][0] / 900);
      if (mb.has(k0) && mb.has(k1)) { xs.push(a[i][1] / a[i - 1][1] - 1); ys.push(mb.get(k1) / mb.get(k0) - 1); }
    }
    if (xs.length < 12) return null;
    const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
    const mx = mean(xs), my = mean(ys);
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < xs.length; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
    return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
  }
  let cmpPending = false;
  function drawCmpSoon() { if (!cmpPending) { cmpPending = true; setTimeout(() => { cmpPending = false; drawCmp(); }, 3000); } }
  function drawCmp() {
    const svg = $('cmpSvg');
    const W = svg.clientWidth || 500, H = svg.clientHeight || 220;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.replaceChildren();
    const now = Date.now() / 1000, from = now - 24 * 3600;
    let bpts = btc15 ? btc15.slice() : null;
    if (bpts && live.btc != null) bpts.push([Math.floor(now), live.btc]);
    const nqRaw = market && market.nqIntra && market.nqIntra.pts;
    const b = bpts ? pctSeries(bpts, from) : null;
    const q = nqRaw ? pctSeries(nqRaw, from) : null;
    if (!b && !q) { svg.append(Object.assign(svgEl('text', { x: 12, y: H / 2, fill: '#8794a6', 'font-size': 13 }), { textContent: '차트 데이터를 기다리는 중이에요' })); return; }
    const all = [0, ...(b || []).map((x) => x[1]), ...(q || []).map((x) => x[1])];
    let lo = Math.min(...all), hi = Math.max(...all);
    const padY = Math.max(0.3, (hi - lo) * 0.12); lo -= padY; hi += padY;
    const L = 8, R = W - 44, T = 10, B = H - 22;
    const X = (t) => L + ((t - from) / (now - from)) * (R - L);
    const Y = (v) => T + ((hi - v) / (hi - lo)) * (B - T);
    const step = (hi - lo) > 8 ? 4 : (hi - lo) > 4 ? 2 : (hi - lo) > 2 ? 1 : 0.5;
    for (let g = Math.ceil(lo / step) * step; g <= hi; g += step) {
      const y = Y(g);
      svg.append(svgEl('line', { x1: L, x2: R, y1: y, y2: y, stroke: Math.abs(g) < 1e-9 ? '#9aa6b6' : '#e8ecf2', 'stroke-dasharray': Math.abs(g) < 1e-9 ? '4 3' : '' }));
      const t = svgEl('text', { x: R + 6, y: y + 4, fill: '#8794a6', 'font-size': 11, 'font-family': 'Space Grotesk, sans-serif' }); t.textContent = (g > 0 ? '+' : '') + (Math.round(g * 10) / 10) + '%';
      svg.append(t);
    }
    const line = (s, color) => {
      if (!s) return;
      svg.append(svgEl('polyline', { points: s.map(([t, v]) => X(t).toFixed(1) + ',' + Y(v).toFixed(1)).join(' '), fill: 'none', stroke: color, 'stroke-width': 2.2, 'stroke-linejoin': 'round' }));
      const [lt, lv] = s[s.length - 1];
      svg.append(svgEl('circle', { cx: X(lt), cy: Y(lv), r: 4, fill: color }));
    };
    line(q, '#3b6fe0'); line(b, '#f7931a');
    drawSpark(bpts ? bpts.filter(([t]) => t >= from) : null);
    [['24시간 전', L, 'start'], ['지금', R, 'end']].forEach(([s, x, a]) => { const t = svgEl('text', { x, y: H - 4, fill: '#8794a6', 'font-size': 11, 'text-anchor': a }); t.textContent = s; svg.append(t); });

    const bv = b ? b[b.length - 1][1] : null, qv = q ? q[q.length - 1][1] : null;
    const cb = $('cmpBtc'); cb.textContent = pct(bv); tone(cb, bv);
    const cq = $('cmpNq'); cq.textContent = pct(qv); tone(cq, qv);
    const v = $('cmpVerdict');
    if (bv != null && qv != null) {
      const gap = Math.abs(bv - qv), r = bpts && nqRaw ? corr(bpts.filter(([t]) => t >= from), nqRaw.filter(([t]) => t >= from)) : null;
      const rel = r == null ? '' : r >= 0.5 ? '같이 움직이는 중' : r >= 0.25 ? '느슨하게 같이 움직임' : '따로 움직이는 중';
      v.replaceChildren(el('b', null, '지금은 ' + (bv >= qv ? '비트코인' : '나스닥') + ' 우세'), el('span', { class: 'num' }, '격차 ' + gap.toFixed(2) + '%p'), r == null ? null : el('span', null, rel + ' (상관 ' + r.toFixed(2) + ')'));
    }
  }
  function drawSpark(pts) {
    const svg = $('btcSpark');
    const W = svg.clientWidth || 300, H = svg.clientHeight || 80;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.replaceChildren();
    if (!pts || pts.length < 2) return;
    const vs = pts.map((p) => p[1]), lo = Math.min(...vs), hi = Math.max(...vs), span = hi - lo || 1;
    const t0 = pts[0][0], t1 = pts[pts.length - 1][0] || t0 + 1;
    const xy = pts.map(([t, v]) => [((t - t0) / (t1 - t0 || 1)) * (W - 6) + 1, 6 + ((hi - v) / span) * (H - 12)]);
    const up = vs[vs.length - 1] >= vs[0], col = up ? '#109a5c' : '#e0383e';
    const line = xy.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
    svg.append(svgEl('polygon', { points: '1,' + H + ' ' + line + ' ' + xy[xy.length - 1][0].toFixed(1) + ',' + H, fill: up ? '#e6f6ee' : '#fdecec' }));
    svg.append(svgEl('polyline', { points: line, fill: 'none', stroke: col, 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  }
  const ro = new ResizeObserver(() => drawCmp());
  ro.observe($('cmpSvg')); ro.observe($('btcSpark'));
  { const on = document.querySelector('.tabs a.on'); if (on) on.parentElement.scrollLeft = on.offsetLeft - 40; }

  // ---------- OKX websocket ----------
  function startOkx() {
    let ws, ping, retry = 0;
    const open = () => {
      try { ws = new WebSocket('wss://ws.okx.com:8443/ws/v5/public'); } catch { setTimeout(open, 5000); return; }
      ws.onopen = () => {
        retry = 0; conn.okx = true; paintStatus();
        ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'tickers', instId: 'BTC-USDT-SWAP' }, { channel: 'funding-rate', instId: 'BTC-USDT-SWAP' }] }));
        clearInterval(ping); ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25000);
      };
      ws.onmessage = (e) => {
        if (e.data === 'pong') return;
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (!m.arg || !Array.isArray(m.data) || !m.data[0]) return;
        const d = m.data[0];
        if (m.arg.channel === 'tickers') { live.btc = num(d.last); live.open24h = num(d.open24h); live.high24h = num(d.high24h); live.low24h = num(d.low24h); }
        else if (m.arg.channel === 'funding-rate') live.funding = num(d.fundingRate);
        paintBtc();
      };
      ws.onclose = () => { conn.okx = false; paintStatus(); clearInterval(ping); setTimeout(open, Math.min(30000, 2000 * 2 ** retry++)); };
      ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
    };
    open();
  }

  // ---------- Upbit websocket ----------
  function startUpbit() {
    let ws, retry = 0;
    const codes = ['KRW-BTC', 'KRW-USDT', ...COINS.map((c) => c[0])];
    const open = () => {
      try { ws = new WebSocket('wss://api.upbit.com/websocket/v1'); } catch { setTimeout(open, 8000); return; }
      ws.binaryType = 'blob';
      ws.onopen = () => { retry = 0; conn.upbit = true; paintStatus(); ws.send(JSON.stringify([{ ticket: 'biv-sheet-' + Math.random().toString(36).slice(2) }, { type: 'ticker', codes }])); };
      ws.onmessage = async (e) => {
        try {
          const d = JSON.parse(typeof e.data === 'string' ? e.data : await e.data.text());
          if (!d.code || d.trade_price == null) return;
          live.up[d.code] = { price: num(d.trade_price), chg: num(d.signed_change_rate) * 100 };
          if (d.code === 'KRW-BTC') paintBtc(); else paintCoinsSoon();
        } catch { /* ignore malformed frame */ }
      };
      ws.onclose = () => { conn.upbit = false; paintStatus(); setTimeout(open, Math.min(60000, 3000 * 2 ** retry++)); };
      ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
    };
    open();
  }

  // ---------- TradingView widgets (heatmap, ticker tape) ----------
  function tvWidget(box, file, cfg) {
    box.replaceChildren();
    const wrap = el('div', { class: 'tradingview-widget-container', style: 'height:100%;width:100%' }, el('div', { class: 'tradingview-widget-container__widget', style: 'height:100%;width:100%' }));
    const sc = document.createElement('script');
    sc.src = 'https://s3.tradingview.com/external-embedding/' + file;
    sc.async = true;
    sc.textContent = JSON.stringify(cfg);
    wrap.append(sc); box.append(wrap);
  }
  let heatSrc = store.get('biv.heatSrc', 'SPX500');
  if (!['SPX500', 'NASDAQ100'].includes(heatSrc)) heatSrc = 'SPX500';
  function mountHeat() {
    tvWidget($('heatBox'), 'embed-widget-stock-heatmap.js', {
      exchanges: [], dataSource: heatSrc, grouping: 'sector', blockSize: 'market_cap_basic', blockColor: 'change',
      locale: 'kr', symbolUrl: '', colorTheme: 'light', hasTopBar: false, isDataSetEnabled: false, isZoomEnabled: true,
      hasSymbolTooltip: true, isMonoSize: false, width: '100%', height: '100%'
    });
  }
  document.querySelectorAll('#heatSrc button').forEach((b) => {
    b.classList.toggle('on', b.dataset.src === heatSrc);
    b.addEventListener('click', () => {
      heatSrc = b.dataset.src; store.set('biv.heatSrc', heatSrc);
      document.querySelectorAll('#heatSrc button').forEach((x) => x.classList.toggle('on', x === b));
      mountHeat();
    });
  });
  function mountTape() {
    tvWidget($('tape'), 'embed-widget-ticker-tape.js', {
      symbols: [
        { proName: 'BINANCE:BTCUSDT', title: '비트코인' }, { proName: 'BINANCE:ETHUSDT', title: '이더리움' },
        { proName: 'OANDA:NAS100USD', title: '나스닥100' }, { proName: 'OANDA:SPX500USD', title: 'S&P500' },
        { proName: 'NASDAQ:NVDA', title: '엔비디아' }, { proName: 'NASDAQ:MSTR', title: '스트레티지' },
        { proName: 'NASDAQ:COIN', title: '코인베이스' }, { proName: 'NASDAQ:HOOD', title: '로빈후드' },
        { proName: 'NASDAQ:IREN', title: '아이렌' }, { proName: 'FX_IDC:USDKRW', title: '달러/원' }, { proName: 'FX:USDJPY', title: '달러/엔' }
      ],
      showSymbolLogo: true, isTransparent: true, displayMode: 'adaptive', colorTheme: 'light', locale: 'kr'
    });
  }

  // ---------- data files ----------
  async function loadJson(path) {
    const r = await fetch(path + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error(path + ' ' + r.status);
    return r.json();
  }
  async function refresh(first) {
    try { market = await loadJson('data/market.json'); } catch { /* keep last */ }
    try { briefing = await loadJson('data/briefing.json'); } catch { /* keep last */ }
    paintMacro(); paintTemps(); paintStocks(); paintEvents(); paintBtc(); tick();
    if (first || !btc15) loadBtc15(); else drawCmp();
  }

  // ---------- boot ----------
  paintStatus(); paintCoins(); paintMacro(); paintTemps(); tick();
  setInterval(tick, 1000);
  mountHeat(); mountTape();
  refresh(true);
  startOkx(); startUpbit();
  setInterval(() => refresh(false), 60000);
  setInterval(loadBtc15, 5 * 60000);
}
