/* BIV — Btc InVesting. Public market data only; no exchange account. */
{
  'use strict';

  // ---------- helpers ----------
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    if (props) for (const k in props) {
      if (k === 'style') n.style.cssText = props[k];
      else if (k === 'class') n.className = props[k];
      else n.setAttribute(k, props[k]);
    }
    for (const c of kids) if (c != null) n.append(c instanceof Node ? c : String(c));
    return n;
  };
  const num = (v) => { const x = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(x) ? x : null; };
  const fmt = (x, d = 0) => x == null ? '—' : x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const sgn = (x, d = 2) => x == null ? '' : (x >= 0 ? '+' : '') + x.toFixed(d);
  const pctTxt = (x, d = 2) => x == null ? '' : sgn(x, d) + '%';
  const setTxt = (id, t) => { const n = $(id); if (n) n.textContent = t; };
  const tone = (n, x) => { n.classList.remove('pos', 'neg'); if (x > 0) n.classList.add('pos'); else if (x < 0) n.classList.add('neg'); };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } }
  };
  const KST = 9 * 3600;
  const kstTime = (d) => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

  // ---------- state ----------
  const live = { last: null, open24h: null, high24h: null, low24h: null, funding: null, nextFunding: null, oiUsd: null, oiCcy: null, usdt: null, usdtChg: null };
  let market = null, briefing = null;

  // ---------- tabs ----------
  function route() {
    const tab = ['#risk', '#brief', '#trade'].includes(location.hash) ? location.hash.slice(1) : 'home';
    ['home', 'brief', 'trade', 'risk'].forEach((v) => { $(v).hidden = tab !== v; });
    window.scrollTo(0, 0);
    document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
    if (tab === 'home' && btc.chart) btc.chart.timeScale().fitContent();
  }
  window.addEventListener('hashchange', route);

  // ---------- share (owner only) ----------
  // The share button is shown only on devices opened once with the owner link (#owner=CODE).
  // Only the SHA-256 of the code is stored here, never the code itself.
  const OWNER_HASH = 'b0ce00f0aec2d71ce793b8a1b2b25ecab7f35a1d0cc26460c57c658646501c2c';
  async function checkOwner() {
    const m = location.hash.match(/^#owner=([A-Za-z0-9_-]+)$/);
    if (m && window.crypto && crypto.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1]));
      const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
      if (hex === OWNER_HASH) store.set('biv.owner', true);
      history.replaceState(null, '', location.pathname + '#home');
      route();
    }
    $('shareBtn').hidden = !store.get('biv.owner', false);
  }
  checkOwner();
  $('shareBtn').addEventListener('click', () => {
    const p = $('sharePanel'); p.hidden = !p.hidden;
    $('shareUrl').value = location.href.split('#')[0];
  });
  $('copyBtn').addEventListener('click', async () => {
    const b = $('copyBtn');
    try { await navigator.clipboard.writeText($('shareUrl').value); b.textContent = '복사됐어요'; }
    catch { $('shareUrl').select(); b.textContent = '선택됨, 복사하세요'; }
    setTimeout(() => { b.textContent = '주소 복사'; }, 2000);
  });

  // ---------- connection status ----------
  const conn = { okx: false, upbit: false };
  function paintStatus() {
    const s = $('wsStatus');
    const ok = conn.okx;
    s.classList.toggle('live', ok); s.classList.toggle('bad', !ok);
    setTxt('wsText', ok ? (conn.upbit ? '실시간 연결됨' : '실시간 연결됨 (업비트 대기)') : '실시간 재연결 중…');
  }

  // ---------- BTC chart ----------
  const BAR = { '1m': ['1m', 60], '5m': ['5m', 300], '15m': ['15m', 900], '1H': ['1H', 3600], '4H': ['4H', 14400], '1D': ['1Dutc', 86400], '1W': ['1Wutc', 604800] };
  const btc = { chart: null, series: null, tf: store.get('biv.btcTf', '4H'), last: null, lines: [] };
  if (!BAR[btc.tf]) btc.tf = '4H';
  let paintPending = false;

  function initChart() {
    if (!window.LightweightCharts) { setTxt('btcChartMsg', '차트 라이브러리를 불러오지 못했어요. 새로고침해 주세요.'); return; }
    const c = $('btcChart');
    btc.chart = LightweightCharts.createChart(c, {
      autoSize: true,
      layout: { background: { color: 'transparent' }, textColor: '#aab3bf', fontFamily: 'Space Grotesk, IBM Plex Sans KR, sans-serif' },
      grid: { vertLines: { color: '#1c222a' }, horzLines: { color: '#1c222a' } },
      rightPriceScale: { borderColor: '#232a33' },
      timeScale: { borderColor: '#232a33', timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 }
    });
    btc.series = btc.chart.addCandlestickSeries({
      upColor: '#2ebd85', downColor: '#f6465d', borderVisible: false, wickUpColor: '#2ebd85', wickDownColor: '#f6465d',
      priceFormat: { type: 'price', precision: 1, minMove: 0.1 }
    });
  }

  async function fetchCandlesDirect(tf) {
    const url = 'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&limit=300&bar=' + BAR[tf][0];
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('okx ' + r.status);
    const j = await r.json();
    if (!Array.isArray(j.data) || !j.data.length) throw new Error('okx empty');
    return j.data.map((d) => [Number(d[0]) / 1000, +d[1], +d[2], +d[3], +d[4]]).reverse();
  }

  async function loadCandles(tf) {
    if (!btc.series) return;
    let rows = null;
    try { rows = await fetchCandlesDirect(tf); } catch { rows = market && market.btcCandles && market.btcCandles[tf]; }
    if (!rows || !rows.length) { $('btcChartMsg').hidden = false; setTxt('btcChartMsg', '차트 데이터를 기다리는 중이에요.'); return false; }
    if (tf !== btc.tf) return true;
    const data = rows.map((r) => ({ time: r[0] + KST, open: r[1], high: r[2], low: r[3], close: r[4] }));
    btc.series.setData(data);
    btc.last = Object.assign({}, data[data.length - 1]);
    btc.chart.timeScale().fitContent();
    $('btcChartMsg').hidden = true;
    drawPlanLines();
    return true;
  }

  function pushLiveCandle() {
    if (!btc.series || !btc.last || live.last == null) return;
    const period = BAR[btc.tf][1];
    const now = Math.floor(Date.now() / 1000) + KST;
    const p = live.last;
    if (now >= btc.last.time + period) {
      const k = Math.floor((now - btc.last.time) / period);
      btc.last = { time: btc.last.time + k * period, open: p, high: p, low: p, close: p };
    } else {
      btc.last.close = p; btc.last.high = Math.max(btc.last.high, p); btc.last.low = Math.min(btc.last.low, p);
    }
    btc.series.update(Object.assign({}, btc.last));
  }

  document.querySelectorAll('#btcFrames button').forEach((b) => {
    b.classList.toggle('on', b.dataset.tf === btc.tf);
    b.addEventListener('click', () => {
      btc.tf = b.dataset.tf; store.set('biv.btcTf', btc.tf);
      document.querySelectorAll('#btcFrames button').forEach((x) => x.classList.toggle('on', x === b));
      loadCandles(btc.tf);
    });
  });

  // ---------- my plan (TP / SL lines) ----------
  const plan = store.get('biv.plan', { entry: '', tp: '', sl: '' });
  $('inEntry').value = plan.entry; $('inTp').value = plan.tp; $('inSl').value = plan.sl;
  [['inEntry', 'entry'], ['inTp', 'tp'], ['inSl', 'sl']].forEach(([id, k]) => {
    $(id).addEventListener('input', () => { plan[k] = $(id).value; store.set('biv.plan', plan); drawPlanLines(); renderPlan(); });
  });

  function drawPlanLines() {
    if (!btc.series) return;
    btc.lines.forEach((l) => btc.series.removePriceLine(l));
    btc.lines = [];
    const add = (v, color, title, style) => {
      const p = num(v); if (!p || p <= 0) return;
      btc.lines.push(btc.series.createPriceLine({ price: p, color, lineWidth: 2, lineStyle: style, axisLabelVisible: true, title }));
    };
    add(plan.entry, '#c9d1db', '진입', 1);
    add(plan.tp, '#f7931a', 'TP', 2);
    add(plan.sl, '#f6465d', 'SL', 2);
  }

  function renderPlan() {
    const tp = num(plan.tp), sl = num(plan.sl), cur = live.last;
    const body = $('planBody'); body.replaceChildren();
    if (!tp || !sl || tp === sl) { setTxt('planSide', '직접 입력'); body.append(el('p', { class: 'muted small' }, 'BTC 차트 아래에 목표가(TP)와 손절가(SL)를 넣으면 거리가 표시돼요.')); return; }
    const isLong = tp > sl;
    setTxt('planSide', (isLong ? '롱' : '숏') + ' · 직접 입력');
    if (cur == null) { body.append(el('p', { class: 'muted small' }, '현재가를 기다리는 중이에요.')); return; }
    let prog = isLong ? (cur - sl) / (tp - sl) : (sl - cur) / (sl - tp);
    prog = Math.min(1, Math.max(0, prog));
    const bar = el('div', { class: 'plan-bar' }, el('span', { style: 'left:' + (prog * 100).toFixed(1) + '%' }));
    const dt = tp - cur, ds = sl - cur;
    body.append(
      bar,
      el('div', { class: 'between small num muted' }, el('span', null, 'SL ' + fmt(sl)), el('span', null, '현재 ' + fmt(cur)), el('span', null, 'TP ' + fmt(tp))),
      el('span', { class: 'small' }, 'TP까지 ', el('b', { class: 'num' }, fmt(Math.abs(dt)) + ' (' + pctTxt((dt / cur) * 100) + ')'), ' · SL까지 ', el('b', { class: 'num' }, fmt(Math.abs(ds)) + ' (' + pctTxt((ds / cur) * 100) + ')'))
    );
    const hitTp = isLong ? cur >= tp : cur <= tp, hitSl = isLong ? cur <= sl : cur >= sl;
    if (hitTp || hitSl) body.append(el('div', { class: 'alert', style: hitTp ? 'background:#143326;color:#5fe0a8' : 'background:#3a1820;color:#ff8a98' }, hitTp ? '현재가가 TP에 닿았어요.' : '현재가가 SL에 닿았어요.'));
  }

  // ---------- OKX websocket ----------
  function startOkx() {
    let ws, ping, retry = 0;
    const open = () => {
      try { ws = new WebSocket('wss://ws.okx.com:8443/ws/v5/public'); } catch { setTimeout(open, 5000); return; }
      ws.onopen = () => {
        retry = 0; conn.okx = true; paintStatus();
        ws.send(JSON.stringify({ op: 'subscribe', args: [
          { channel: 'tickers', instId: 'BTC-USDT-SWAP' },
          { channel: 'funding-rate', instId: 'BTC-USDT-SWAP' },
          { channel: 'open-interest', instId: 'BTC-USDT-SWAP' },
          { channel: 'tickers', instId: 'ETH-USDT-SWAP' }
        ] }));
        clearInterval(ping); ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25000);
      };
      ws.onmessage = (e) => {
        if (e.data === 'pong') return;
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (!m.arg || !Array.isArray(m.data) || !m.data[0]) return;
        const d = m.data[0];
        if (m.arg.channel === 'tickers' && m.arg.instId === 'ETH-USDT-SWAP') {
          live.eth = num(d.last); live.ethOpen = num(d.open24h); paintFxSoon();
        } else if (m.arg.channel === 'tickers') {
          live.last = num(d.last); live.open24h = num(d.open24h); live.high24h = num(d.high24h); live.low24h = num(d.low24h);
          paintBtc();
        } else if (m.arg.channel === 'funding-rate') {
          live.funding = num(d.fundingRate); live.nextFunding = num(d.fundingTime); paintBtc();
        } else if (m.arg.channel === 'open-interest') {
          live.oiUsd = num(d.oiUsd); live.oiCcy = num(d.oiCcy); paintBtc();
        }
      };
      ws.onclose = () => {
        conn.okx = false; paintStatus(); clearInterval(ping);
        setTimeout(open, Math.min(30000, 2000 * 2 ** retry++));
      };
      ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
    };
    open();
  }

  let lastPaint = 0;
  function paintBtc() {
    const now = Date.now();
    if (now - lastPaint < 400) { if (!paintPending) { paintPending = true; setTimeout(() => { paintPending = false; paintBtc(); }, 450); } return; }
    lastPaint = now;
    if (live.last != null) {
      setTxt('btcPrice', fmt(live.last, 1));
      const ch = live.open24h ? ((live.last - live.open24h) / live.open24h) * 100 : null;
      const n = $('btcChg'); n.textContent = pctTxt(ch); tone(n, ch);
      setTxt('btcHigh', fmt(live.high24h)); setTxt('btcLow', fmt(live.low24h));
      document.title = fmt(live.last, 0) + ' · BIV';
      pushLiveCandle();
      renderPlan(); headline();
      if (!$('brief').hidden) paintSnap();
    }
    if (live.funding != null) {
      setTxt('btcFunding', sgn(live.funding * 100, 4) + '%');
      if (live.nextFunding) {
        const left = Math.max(0, live.nextFunding - Date.now());
        const h = Math.floor(left / 3600000), mi = Math.floor((left % 3600000) / 60000);
        setTxt('btcFundingNext', '(정산까지 ' + h + ':' + String(mi).padStart(2, '0') + ')');
      }
    }
    const oi = live.oiUsd != null ? live.oiUsd : (live.oiCcy != null && live.last != null ? live.oiCcy * live.last : null);
    if (oi != null) setTxt('btcOi', '$' + (oi / 1e9).toFixed(2) + 'B');
    paintFx();
  }

  // ---------- Upbit websocket (USDT/KRW) ----------
  function startUpbit() {
    let ws, retry = 0;
    const open = () => {
      try { ws = new WebSocket('wss://api.upbit.com/websocket/v1'); } catch { setTimeout(open, 8000); return; }
      ws.binaryType = 'blob';
      ws.onopen = () => { retry = 0; conn.upbit = true; paintStatus(); ws.send(JSON.stringify([{ ticket: 'biv-' + Math.random().toString(36).slice(2) }, { type: 'ticker', codes: ['KRW-USDT', 'KRW-BTC'] }])); };
      ws.onmessage = async (e) => {
        try {
          const txt = typeof e.data === 'string' ? e.data : await e.data.text();
          const d = JSON.parse(txt);
          if (d.code === 'KRW-BTC') { live.upbitBtc = num(d.trade_price); return; }
          if (d.trade_price != null) { live.usdt = num(d.trade_price); live.usdtChg = num(d.signed_change_rate); paintFx(); }
        } catch { /* ignore malformed frame */ }
      };
      ws.onclose = () => { conn.upbit = false; paintStatus(); setTimeout(open, Math.min(60000, 3000 * 2 ** retry++)); };
      ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
    };
    open();
  }

  // ---------- Nasdaq (TradingView widget) ----------
  const NQ_SYMBOL = 'OANDA:NAS100USD';
  const nq = { tf: store.get('biv.nqTf', '240') };
  function tvWidget(box, file, cfg) {
    box.replaceChildren();
    const wrap = el('div', { class: 'tradingview-widget-container', style: 'height:100%;width:100%' }, el('div', { class: 'tradingview-widget-container__widget', style: 'height:100%;width:100%' }));
    const sc = document.createElement('script');
    sc.src = 'https://s3.tradingview.com/external-embedding/' + file;
    sc.async = true;
    sc.textContent = JSON.stringify(cfg);
    wrap.append(sc); box.append(wrap);
  }
  function mountNq() {
    tvWidget($('nqChart'), 'embed-widget-advanced-chart.js', {
      autosize: true, symbol: NQ_SYMBOL, interval: nq.tf, timezone: 'Asia/Seoul', theme: 'dark', style: '1', locale: 'kr',
      hide_top_toolbar: true, hide_legend: false, allow_symbol_change: false, save_image: false, calendar: false,
      hide_volume: true, backgroundColor: 'rgba(21,26,33,1)', gridColor: 'rgba(35,42,51,1)', support_host: 'https://www.tradingview.com'
    });
  }
  function mountNqQuote() {
    tvWidget($('nqQuote'), 'embed-widget-single-quote.js', { symbol: NQ_SYMBOL, width: '100%', isTransparent: true, colorTheme: 'dark', locale: 'kr' });
  }
  if (!['1', '5', '15', '60', '240', 'D', 'W'].includes(nq.tf)) nq.tf = '240';
  document.querySelectorAll('#nqFrames button').forEach((b) => {
    b.classList.toggle('on', b.dataset.tf === nq.tf);
    b.addEventListener('click', () => {
      nq.tf = b.dataset.tf; store.set('biv.nqTf', nq.tf);
      document.querySelectorAll('#nqFrames button').forEach((x) => x.classList.toggle('on', x === b));
      mountNq();
    });
  });

  function nySession() {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(new Date()).map((p) => [p.type, p.value]));
    const wd = parts.weekday, mins = (+parts.hour % 24) * 60 + +parts.minute;
    const open = 9 * 60 + 30, close = 16 * 60;
    const hm = (m) => Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0');
    if (wd === 'Sat' || wd === 'Sun') return '주말 · 미국 정규장 휴장';
    if (mins < open) return '정규장 개장까지 ' + hm(open - mins);
    if (mins < close) return '정규장 진행 중 · 마감까지 ' + hm(close - mins);
    return wd === 'Fri' ? '오늘 정규장 마감 · 다음 개장 월요일' : '정규장 마감 · 내일 개장까지 ' + hm(24 * 60 - mins + open);
  }

  // ---------- meters (Fear & Greed, VIX) ----------
  const KW = {
    '적극매수': ['#176b4a', '#ffffff'], '매수': ['#143326', '#5fe0a8'], '중립': ['#262c35', '#c9d1db'],
    '매도': ['#3a1820', '#ff8a98'], '적극매도': ['#b3263a', '#ffffff']
  };
  const SEGC = { '적극매수': '#176b4a', '매수': '#2b8a62', '중립': '#4a525e', '매도': '#b0505f', '적극매도': '#b3263a' };
  function meter(title, value, sub, bounds, labels, zones, note) {
    const card = el('article', { class: 'card meter' });
    if (value == null) { card.append(el('span', { class: 'muted' }, title), el('p', { class: 'muted small' }, '데이터를 기다리는 중이에요.')); return card; }
    let i = 0; while (i < 4 && value >= bounds[i + 1]) i++;
    const frac = Math.min(1, Math.max(0, (value - bounds[i]) / (bounds[i + 1] - bounds[i])));
    const kw = labels[i];
    const segs = el('div', { class: 'segs' });
    labels.forEach((l, j) => segs.append(el('div', null,
      el('span', { class: 'bar', style: 'background:' + SEGC[l] + ';opacity:' + (j === i ? 1 : 0.45) }),
      el('span', { class: 'lb', style: 'color:' + (j === i ? '#fff' : '#8b95a3') + ';font-weight:' + (j === i ? 700 : 400) }, l),
      el('span', { class: 'rg num' }, j === 4 ? bounds[j] + '+' : bounds[j] + '–' + bounds[j + 1]))));
    card.append(
      el('div', { class: 'meter-top' },
        el('div', null, el('span', { class: 'muted' }, title),
          el('div', { class: 'meter-val' }, el('span', { class: 'big2 num' }, String(Math.round(value * 100) / 100)), el('span', { class: 'small', style: 'color:#c9d1db' }, zones[i] + (sub ? ' · ' + sub : '')))),
        el('span', { class: 'kw', style: 'background:' + KW[kw][0] + ';color:' + KW[kw][1] }, kw + ' 신호')),
      el('div', { class: 'scale' }, segs, el('span', { class: 'caret', style: 'left:' + (((i + frac) / 5) * 100).toFixed(1) + '%' })),
      el('span', { class: 'muted small' }, note));
    return card;
  }
  function paintMeters() {
    const m = market || {};
    const fgB = [0, 25, 45, 56, 76, 100], fgL = ['적극매수', '매수', '중립', '매도', '적극매도'], fgZ = ['극단적 공포', '공포', '중립', '탐욕', '극단적 탐욕'];
    const hist = (o) => o ? ['어제 ' + (o.prev != null ? Math.round(o.prev) : '—'), '1주 전 ' + (o.weekAgo != null ? Math.round(o.weekAgo) : '—')].join(' · ') : '';
    const c = m.fgCrypto, s = m.fgStock, v = m.vix;
    $('meters').replaceChildren(
      meter('코인 공포탐욕 지수', c ? num(c.value) : null, hist(c), fgB, fgL, fgZ, '역발상 기준: 모두가 겁낼 때 매수, 욕심낼 때 매도. 참고 신호예요.'),
      meter('미국 주식 공포탐욕 지수 (CNN)', s ? num(s.value) : null, hist(s), fgB, fgL, fgZ, '나스닥·S&P 시장 심리. 역발상 기준 참고 신호예요.'),
      meter('VIX 변동성 지수', v ? num(v.price) : null, v ? pctTxt(v.changePct) : '', [0, 12, 15, 25, 35, 60], ['적극매도', '매도', '중립', '매수', '적극매수'], ['과도한 안심', '안심', '보통', '불안', '공포'], 'VIX가 치솟을수록(공포) 역발상 매수, 너무 낮으면(방심) 경계. 참고 신호예요.')
    );
  }

  // ---------- assets & FX (with 30-day sparklines) ----------
  function sparkSvg(vals) {
    const v = (vals || []).filter((x) => Number.isFinite(x));
    if (v.length < 2) return el('span', { class: 'spark' });
    const lo = Math.min(...v), hi = Math.max(...v), W = 120, H = 34, span = hi - lo || 1;
    const pts = v.map((x, i) => (i / (v.length - 1) * W).toFixed(1) + ',' + (H - 3 - ((x - lo) / span) * (H - 6)).toFixed(1)).join(' ');
    const col = v[v.length - 1] >= v[0] ? '#2ebd85' : '#f6465d';
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'spark'); svg.setAttribute('aria-hidden', 'true');
    const pl = document.createElementNS(ns, 'polyline');
    pl.setAttribute('points', pts); pl.setAttribute('fill', 'none'); pl.setAttribute('stroke', col); pl.setAttribute('stroke-width', '1.8'); pl.setAttribute('vector-effect', 'non-scaling-stroke'); pl.setAttribute('stroke-linejoin', 'round');
    svg.append(pl);
    return svg;
  }
  const withLive = (sp, p) => (sp && sp.length && p != null ? sp.slice(0, -1).concat([p]) : sp);
  function fxCard(label, sub, value, change, chgNum, sp) {
    const c = el('span', { class: 'num small fx-chg' }, change); tone(c, chgNum);
    return el('div', { class: 'fx' },
      el('div', { class: 'fx-l' }, el('div', { class: 'small', style: 'color:#c9d1db' }, label), el('div', { class: 'small', style: 'color:#8b95a3' }, sub)),
      sparkSvg(sp),
      el('div', { class: 'fx-r' }, el('b', { class: 'num' }, value), c));
  }
  let fxPending = false;
  function paintFxSoon() { if (!fxPending) { fxPending = true; setTimeout(() => { fxPending = false; paintFx(); }, 800); } }
  function paintFx() {
    const m = market || {};
    const uk = m.usdkrw || {}, uj = m.usdjpy || {}, jk = m.jpykrw100 || {}, dx = m.dxy || {}, au = m.gold || {}, et = m.eth || {};
    const usdt = live.usdt != null ? live.usdt : (m.usdtkrw ? num(m.usdtkrw.price) : null);
    const usdtChg = live.usdt != null && live.usdtChg != null ? live.usdtChg * 100 : (m.usdtkrw ? num(m.usdtkrw.changePct) : null);
    const prem = usdt != null && num(uk.price) ? (usdt / uk.price - 1) * 100 : null;
    const eth = live.eth != null ? live.eth : num(et.price);
    const ethChg = live.eth != null && live.ethOpen ? (live.eth / live.ethOpen - 1) * 100 : num(et.changePct);
    $('fxCol').replaceChildren(
      fxCard('이더리움 · ETH' + (live.eth != null ? ' (실시간)' : ''), 'OKX 무기한 · 30일', fmt(eth, 1), pctTxt(ethChg), ethChg, withLive(et.spark, live.eth)),
      fxCard('금 · 온스당 달러', '금 선물 · 30일', fmt(num(au.price), 1), pctTxt(num(au.changePct)), num(au.changePct), au.spark),
      fxCard('달러 · 원/달러', '달러 인덱스 ' + fmt(num(dx.price), 2) + ' · 30일', fmt(num(uk.price), 1), pctTxt(num(uk.changePct)), num(uk.changePct), uk.spark),
      fxCard('엔화 · 원/100엔', '달러/엔 ' + fmt(num(uj.price), 2) + ' · 30일', fmt(num(jk.price), 2), pctTxt(num(jk.changePct)), num(jk.changePct), jk.spark),
      fxCard('테더 · USDT/원' + (live.usdt != null ? ' (실시간)' : ''), (prem != null ? '환율 대비 ' + pctTxt(prem, 2) : '업비트') + ' · 30일', fmt(usdt, 0), pctTxt(usdtChg), usdtChg, withLive(m.usdtkrw && m.usdtkrw.spark, live.usdt))
    );
  }

  // ---------- carry ----------
  const ST = [['정상', '#143326', '#5fe0a8'], ['주의', '#3a2a12', '#ffb257'], ['경고', '#3a1f14', '#ff9a6b'], ['위험', '#b3263a', '#ffffff']];
  const LV = [['안전', '#143326', '#5fe0a8'], ['주의', '#3a2a12', '#ffb257'], ['경고', '#3a1f14', '#ff9a6b'], ['위험', '#b3263a', '#ffffff']];
  function paintCarry() {
    const c = market && market.carry;
    const box = $('carryChecks'); box.replaceChildren();
    if (!c) { box.append(el('p', { class: 'muted small' }, '데이터를 기다리는 중이에요.')); return; }
    const lv = Math.max(0, Math.min(3, c.level | 0));
    const pill = $('carryLevel'); pill.textContent = LV[lv][0] + ' · ' + lv + '/3단계'; pill.style.background = LV[lv][1]; pill.style.color = LV[lv][2];
    const uj = num(c.usdjpy);
    setTxt('carryUj', fmt(uj, 2));
    if (uj != null) $('carryMark').style.left = Math.min(100, Math.max(0, ((uj - 140) / 20) * 100)).toFixed(1) + '%';
    (c.checks || []).forEach((k) => {
      const l = Math.max(0, Math.min(3, k.lvl | 0));
      box.append(el('div', { class: 'chk' },
        el('span', null, String(k.label), el('span', { class: 'muted', style: 'font-size:12px' }, '  기준 ' + String(k.rule))),
        el('b', { class: 'num' }, k.value == null ? '—' : String(k.value)),
        el('span', { class: 'pill', style: 'min-width:52px;background:' + ST[l][1] + ';color:' + ST[l][2] }, ST[l][0])));
    });
  }

  // ---------- briefing + news ----------
  const TAGC = { up: ['#143326', '#5fe0a8'], down: ['#3a1820', '#ff8a98'], vol: ['#3a2a12', '#ffb257'], unk: ['#262c35', '#c9d1db'] };
  let news = null, newsTag = '전체';
  const ago = (iso) => {
    const t = Date.parse(iso); if (!t) return '';
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    return m < 60 ? m + '분 전' : m < 1440 ? Math.floor(m / 60) + '시간 전' : Math.floor(m / 1440) + '일 전';
  };
  const issueNode = (i) => {
    const c = TAGC[i.tone] || TAGC.unk;
    return el('div', { class: 'issue' }, el('span', { class: 'pill', style: 'background:' + c[0] + ';color:' + c[1] }, String(i.tag || '이슈')),
      el('div', null, el('b', null, String(i.title || '')), el('span', null, String(i.body || ''))));
  };
  function eventNodes(b) {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
    const list = ((b && b.events) || []).filter((e) => !e.date || e.date >= today).slice(0, 8);
    if (!list.length) return [el('p', { class: 'muted small' }, '예정된 주요 일정이 없어요.')];
    return list.map((e) => {
      const d = e.date ? new Date(e.date + 'T00:00:00+09:00') : null;
      const dayTxt = d ? e.date.slice(5).replace('-', '/').replace(/^0/, '').replace('/0', '/') + ' ' + new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', weekday: 'short' }).format(d) : '';
      return el('div', { class: 'ev' }, el('div', { class: 'when num' }, el('span', null, dayTxt), el('b', null, String(e.time || ''))),
        el('div', { class: 'what' + (e.high ? ' hi' : '') }, el('b', null, String(e.title || '')), el('span', null, String(e.note || ''))));
    });
  }
  function paintBriefing() {
    const b = briefing;
    const sum = b && b.summary ? b.summary : '첫 AI 브리핑을 준비하고 있어요. 3시간마다 자동으로 갱신돼요.';
    setTxt('briefSummary', sum); setTxt('bSummary', sum);
    const issues = (b && b.issues) || [];
    $('briefIssues').replaceChildren(...issues.slice(0, 3).map(issueNode));
    $('bIssues').replaceChildren(...issues.slice(0, 8).map(issueNode));
    $('events').replaceChildren(...eventNodes(b));
    $('bEvents').replaceChildren(...eventNodes(b));
    const card = $('bInsightCard');
    const ins = b && b.insight ? String(b.insight) : '';
    card.hidden = !ins;
    if (ins) {
      $('bInsight').replaceChildren(...ins.split(/\n+/).filter(Boolean).map((t) => el('p', null, t)));
      const TONE = { up: ['상승 쪽', '#5fe0a8'], down: ['하락 쪽', '#ff8a98'], vol: ['변동성', '#ffb257'], unk: ['중립', '#c9d1db'] };
      $('bDrivers').replaceChildren(...((b.drivers || []).slice(0, 6).map((d) => {
        const t = TONE[d.tone] || TONE.unk;
        return el('div', { class: 'drv' }, el('b', null, String(d.factor || '')), el('span', null, String(d.read || '')), el('span', { class: 'pill', style: 'background:#1d232c;color:' + t[1] }, t[0]));
      })));
      const srcs = (b.sources || []).filter((x) => x && /^https:\/\//.test(x.url || '')).slice(0, 8);
      $('bSources').replaceChildren(...(srcs.length ? [el('span', null, '근거')] : []), ...srcs.map((x) => el('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, String(x.title || x.url))));
    }
    if (b && b.updatedAt) {
      const t = new Date(b.updatedAt);
      setTxt('bStamp', 'AI 핫이슈 ' + kstTime(t) + ' KST 정리 (' + ago(b.updatedAt) + ') · 3시간마다 갱신 · 헤드라인 10분 간격');
      setTxt('bHead', b.headline || '브리핑');
    } else setTxt('bStamp', '헤드라인 10분 간격 · AI 핫이슈 3시간마다');
  }
  function paintSnap() {
    const m = market || {};
    const cells = [
      ['BTC', live.last != null ? fmt(live.last, 0) : '—'],
      ['코인 공포탐욕', m.fgCrypto && m.fgCrypto.value != null ? String(Math.round(m.fgCrypto.value)) : '—'],
      ['VIX', m.vix ? fmt(num(m.vix.price), 2) : '—'],
      ['원/달러', m.usdkrw ? fmt(num(m.usdkrw.price), 1) : '—'],
      ['달러/엔', m.usdjpy ? fmt(num(m.usdjpy.price), 2) : '—'],
      ['엔캐리', m.carry ? LV[Math.max(0, Math.min(3, m.carry.level | 0))][0] : '—']
    ];
    $('bSnap').replaceChildren(...cells.map(([k, v]) => el('div', null, el('span', null, k), el('b', { class: 'num' }, v))));
  }
  function paintNews() {
    const items = (news && news.items) || [];
    const tags = ['전체'];
    items.forEach((it) => (it.tags || []).forEach((t) => { if (!tags.includes(t)) tags.push(t); }));
    if (!tags.includes(newsTag)) newsTag = '전체';
    $('newsTags').replaceChildren(...tags.map((t) => {
      const b = el('button', { type: 'button', class: t === newsTag ? 'on' : '' }, t);
      b.addEventListener('click', () => { newsTag = t; paintNews(); });
      return b;
    }));
    const list = items.filter((it) => newsTag === '전체' || (it.tags || []).includes(newsTag)).slice(0, 40);
    if (news && news.updatedAt) setTxt('newsStamp', kstTime(new Date(news.updatedAt)) + ' KST 수집');
    if (!list.length) { $('newsList').replaceChildren(el('p', { class: 'muted small' }, '헤드라인이 아직 없어요.')); return; }
    $('newsList').replaceChildren(...list.map((it) => {
      const href = /^https:\/\//.test(it.link || '') ? it.link : '#';
      const meta = el('div', { class: 'meta' }, el('span', null, String(it.source || '')), ...(it.tags || []).map((t) => el('span', { class: 't' }, t)));
      return el('div', { class: 'news' }, el('time', { class: 'num' }, ago(it.time)),
        el('div', null, el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, String(it.title || '')), meta));
    }));
  }

  // ---------- 매매 분석: direction & leverage guide (engine in signals.js) ----------
  const SG = window.BIVSignals;
  const sigRows = {};
  let backtest = null;
  async function loadSigRows() {
    for (const tf of ['4H', '1D', '1W']) {
      try { sigRows[tf] = await fetchCandlesDirect(tf); } catch { sigRows[tf] = market && market.btcCandles && market.btcCandles[tf]; }
    }
    try { backtest = await loadJson('data/backtest.json'); } catch { backtest = null; }
  }
  function sigContext() {
    const m = market || {}, x = m.signals || {};
    const usdkrw = m.usdkrw ? num(m.usdkrw.price) : null;
    const kimchi = live.upbitBtc != null && live.last != null && usdkrw ? (live.upbitBtc / (live.last * usdkrw) - 1) * 100 : x.kimchi;
    const soon = {};
    const evs = ((briefing && briefing.events) || []).filter((e) => e.high && e.date);
    for (const [hk, h] of Object.entries(SG.HORIZONS)) {
      const hit = evs.find((e) => {
        const t = Date.parse(e.date + 'T' + (/^\d\d:\d\d$/.test(e.time || '') ? e.time : '23:59') + ':00+09:00');
        return t >= Date.now() - 3600e3 && t - Date.now() <= h.days * 864e5;
      });
      soon[hk] = hit ? String(hit.title) : null;
    }
    return {
      now: Date.now(), price: live.last, funding: live.funding,
      fg: m.fgCrypto ? num(m.fgCrypto.value) : null,
      oiChg: x.oiChg || null, ls: num(x.ls), taker: num(x.taker), cbPrem: num(x.cbPrem), kimchi: kimchi == null ? null : num(kimchi),
      nq: x.nq || null, dxy20: num(x.dxy20), rates20: num(x.rates20), dvol: num(x.dvol),
      vix: m.vix ? num(m.vix.price) : null, carry: m.carry ? m.carry.level | 0 : null, eventSoon: soon
    };
  }
  const BIAS_COL = { '롱 우세': '#5fe0a8', '약한 롱': '#8fdcb8', '숏 우세': '#ff8a98', '약한 숏': '#ffb3bc', '중립': '#c9d1db' };
  function btLine(hk) {
    const t = backtest && backtest.horizons && backtest.horizons[hk] && backtest.horizons[hk].test;
    if (!t || t.hitRate == null) return el('span', { class: 'muted small' }, '과거 검증 결과를 준비하고 있어요.');
    const best = t.baselineBest != null ? t.baselineBest : Math.max(t.baselineLong, 100 - t.baselineLong);
    const edge = t.edge != null ? t.edge : t.hitRate - best;
    const rel = t.reliability || (edge >= 5 ? '높음' : edge >= 2 ? '보통' : '낮음');
    return el('div', { class: 'bt' },
      el('span', null, '방향 신뢰도 ', el('b', { style: 'color:' + (rel === '높음' ? '#5fe0a8' : rel === '보통' ? '#ffb257' : '#ff8a98') }, rel)),
      el('span', null, '검증 적중률 ', el('b', { class: 'num' }, t.hitRate + '%'), el('span', { class: 'muted' }, ' (한 방향 고정 ' + best + '%)')),
      el('span', null, '신호 빈도 ', el('b', { class: 'num' }, t.coverage + '%')),
      el('span', null, '상한 사용 시 청산 ', el('b', { class: 'num' }, t.liqRate + '%')));
  }
  function lowRel(hk) {
    const t = backtest && backtest.horizons && backtest.horizons[hk] && backtest.horizons[hk].test;
    if (!t || t.hitRate == null) return false;
    const best = t.baselineBest != null ? t.baselineBest : Math.max(t.baselineLong, 100 - t.baselineLong);
    return t.hitRate - best < 2;
  }
  function paintSignals() {
    if (!SG) return;
    const ctx = sigContext();
    const weights = backtest && backtest.weights;
    const bars = { '1d': '4H', '1w': '1D', '1m': '1W' };
    const out = Object.keys(SG.HORIZONS).map((hk) => SG.evaluate(hk, sigRows[bars[hk]], ctx, weights));
    if (out.every((x) => !x)) { setTxt('sigStamp', '차트 데이터를 기다리는 중이에요.'); return; }
    setTxt('sigStamp', '규칙 기반 · ' + kstTime(new Date()) + ' 계산 · 투자 권유 아님');
    $('sigGrid').replaceChildren(...out.filter(Boolean).map((x) => {
      const groups = [];
      x.parts.forEach((p) => { let g = groups.find((q) => q.name === p.group); if (!g) groups.push(g = { name: p.group, items: [] }); g.items.push(p); });
      const list = el('ul');
      groups.forEach((g) => {
        list.append(el('li', { class: 'grp' }, g.name));
        g.items.forEach((p) => {
          const col = p.w === 0 ? '#5b636e' : p.pts > 0 ? '#5fe0a8' : p.pts < 0 ? '#ff8a98' : '#8b95a3';
          const tag = p.w === 0 ? ' 제외' : p.w < 1 ? ' ×' + p.w : '';
          list.append(el('li', { class: p.w === 0 ? 'off' : '' }, el('span', null, p.label), el('b', { style: 'color:' + col }, (p.pts > 0 ? '+' : '') + p.pts + tag)));
        });
      });
      const pos = ((x.ratio + 1) / 2) * 100;
      const volTxt = '예상 변동폭 ±' + (x.volH * 100).toFixed(1) + '% (과거 ' + (x.atrH * 100).toFixed(1) + '%' + (x.dvolH != null ? ' · 옵션 내재 ' + (x.dvolH * 100).toFixed(1) + '%' : '') + ')';
      return el('div', { class: 'sig' },
        el('div', { class: 'sig-top' }, el('span', { class: 'sig-h' }, x.label + ' 기준'), el('span', { class: 'pill', style: 'background:#0d1014;color:#aab3bf' }, '점수 ' + (x.score > 0 ? '+' : '') + x.score.toFixed(1) + ' / ' + x.maxScore.toFixed(1))),
        el('div', { class: 'sig-top' }, el('span', { class: 'sig-bias', style: 'color:' + (lowRel(x.hKey) ? '#8b95a3' : BIAS_COL[x.bias]) }, x.bias + (lowRel(x.hKey) && x.dir !== 0 ? ' (참고만)' : '')),
          el('span', { class: 'sig-lev' }, el('span', { class: 'muted small' }, x.dir === 0 ? '관망 · 최대' : '레버리지 상한'), el('b', { class: 'num' }, x.lev + 'x'))),
        el('div', { class: 'sig-bar' }, el('span', { style: 'left:' + pos.toFixed(1) + '%' })),
        btLine(x.hKey),
        list,
        el('span', { class: 'muted small' }, volTxt + ' · 변동성 기준 최대 ' + x.capLev + 'x'),
        ...x.notes.map((n) => el('span', { class: 'warn' }, '↓ ' + n)));
    }));
    paintBacktestTable();
  }
  function paintBacktestTable() {
    const box = $('btTable'); if (!box) return;
    if (!backtest || !backtest.factors) { box.replaceChildren(el('p', { class: 'muted small' }, '첫 검증이 끝나면 여기에 조건별 결과가 표시돼요.')); return; }
    const hks = ['1d', '1w', '1m'];
    const head = el('tr', null, el('th', null, '조건'), ...hks.map((hk) => el('th', null, SG.HORIZONS[hk].label)));
    const rows = Object.entries(SG.FACTORS).map(([id, f]) => el('tr', null, el('td', null, f.name),
      ...hks.map((hk) => {
        const r = backtest.factors[hk] && backtest.factors[hk][id];
        if (!r) return el('td', { class: 'muted' }, '—');
        if (!r.tested) return el('td', { class: 'muted' }, '검증 불가 ×' + r.weight);
        return el('td', null, el('b', { class: 'num' }, r.hitRate == null ? '—' : r.hitRate + '%'), el('span', { class: 'muted' }, ' n' + r.n + (r.weight === 0 ? ' 제외' : r.weight < 1 ? ' ×' + r.weight : '')));
      })));
    box.replaceChildren(
      el('p', { class: 'muted small' }, (backtest.from || '') + ' ~ ' + (backtest.to || '') + ' · ' + (backtest.method || '') + ' (검증 구간: ' + (backtest.trainTo || '') + ' 이후)'),
      el('div', { class: 'scroll' }, el('table', { class: 'bt-table' }, el('thead', null, head), el('tbody', null, ...rows))),
      el('p', { class: 'muted small' }, '조건 하나만 봤을 때 그 방향이 맞은 비율이에요. 53% 이상은 그대로, 50~53%는 절반만, 50% 미만은 제외해요. 펀딩비·미결제약정·롱숏·테이커는 과거 데이터가 짧아 절반 가중치로 써요.'));
  }
  async function refreshSignals() { await loadSigRows(); paintSignals(); }

  // ---------- headline + stamps ----------
  function headline() {
    const parts = [];
    if (live.last != null && live.open24h) parts.push('BTC ' + pctTxt(((live.last - live.open24h) / live.open24h) * 100, 1));
    const fg = market && market.fgCrypto && num(market.fgCrypto.value);
    if (fg != null) parts.push('코인 공포탐욕 ' + Math.round(fg));
    const c = market && market.carry; if (c) parts.push('엔캐리 ' + LV[Math.max(0, Math.min(3, c.level | 0))][0]);
    if (parts.length) setTxt('headline', parts.join(' · '));
  }

  function paintMarket() {
    const m = market || {};
    setTxt('nqSession', nySession());
    if (m.updatedAt) setTxt('dataStamp', '지표·환율 ' + kstTime(new Date(m.updatedAt)) + ' KST 갱신 (약 10분 간격) · BTC·테더 실시간');
    paintMeters(); paintFx(); paintCarry(); headline();
  }

  async function loadJson(path) {
    const r = await fetch(path + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error(path + ' ' + r.status);
    return r.json();
  }
  async function refreshData(first) {
    try { market = await loadJson('data/market.json'); paintMarket(); if (first) await loadCandles(btc.tf); }
    catch { setTxt('dataStamp', '지표 데이터를 불러오지 못했어요. 잠시 후 다시 시도해요.'); if (first) loadCandles(btc.tf); }
    try { briefing = await loadJson('data/briefing.json'); } catch { briefing = null; }
    paintBriefing();
    try { news = await loadJson('data/news.json'); } catch { news = null; }
    paintNews(); paintSnap();
    if (first) refreshSignals(); else paintSignals();
  }

  // ---------- risk calculator (isolated only) ----------
  const R = { side: 'long' };
  const rIds = ['rBal', 'rRisk', 'rEntry', 'rSl', 'rTp', 'rLev', 'rMmr'];
  const saved = store.get('biv.risk', null);
  if (saved) { rIds.forEach((id) => { if (saved[id] != null) $(id).value = saved[id]; }); if (saved.side) R.side = saved.side; }
  document.querySelectorAll('#riskForm .seg.wide button').forEach((b) => {
    b.classList.toggle('on', b.dataset.side === R.side);
    b.addEventListener('click', () => {
      R.side = b.dataset.side;
      document.querySelectorAll('#riskForm .seg.wide button').forEach((x) => x.classList.toggle('on', x === b));
      calc();
    });
  });
  rIds.forEach((id) => $(id).addEventListener('input', calc));
  $('rUseLive').addEventListener('click', () => { if (live.last != null) { $('rEntry').value = live.last.toFixed(1); calc(); } });

  function calc() {
    const v = (id) => num($(id).value) || 0;
    const o = { side: R.side }; rIds.forEach((id) => { o[id] = $(id).value; }); store.set('biv.risk', o);
    const long = R.side === 'long';
    const bal = v('rBal'), risk = v('rRisk') / 100, E = v('rEntry'), SL = v('rSl'), TP = v('rTp'), L = Math.max(1, v('rLev')), mmr = v('rMmr') / 100;
    setTxt('rLevTxt', L + 'x');
    const dist = long ? E - SL : SL - E, reward = long ? TP - E : E - TP;
    const ok = E > 0 && dist > 0, fee = 0.0005;
    const qty = ok ? (bal * risk) / (dist + E * fee * 2) : 0;
    const notional = qty * E, margin = notional / L, feeAmt = notional * fee * 2;
    const loss = qty * dist + feeAmt, gain = qty * reward - feeAmt;
    const liq = long ? (E * (1 - 1 / L)) / (1 - mmr) : (E * (1 + 1 / L)) / (1 + mmr);
    const rr = ok && reward > 0 ? reward / dist : 0;
    const k = long ? 1 - (SL * (1 - mmr)) / E : (SL * (1 + mmr)) / E - 1;
    const maxL = ok && k > 0 ? Math.min(100, Math.floor(1 / k)) : 0;
    const liqFirst = ok && (long ? liq >= SL : liq <= SL);
    setTxt('rMaxLev', 'SL 기준 최대 ' + (maxL ? maxL + 'x' : '—')); $('rMaxLev').style.color = liqFirst ? '#ff8a98' : '';
    setTxt('oQty', ok ? fmt(qty, 3) + ' BTC' : '—');
    setTxt('oQtySub', ok ? fmt(Math.floor(qty / 0.01)) + '계약 · 포지션 ' + fmt(notional) + ' USDT' : '');
    setTxt('oMargin', ok ? fmt(margin, 1) + ' USDT' : '—');
    setTxt('oMarginSub', ok && bal ? '잔고의 ' + fmt((margin / bal) * 100, 1) + '% · 이 포지션의 최대 손실 한도' : '');
    setTxt('oLoss', ok ? '-' + fmt(loss, 1) : '—'); setTxt('oLossSub', ok && margin ? '증거금의 ' + fmt((loss / margin) * 100, 1) + '% · 수수료 포함' : '');
    setTxt('oGain', ok ? (gain >= 0 ? '+' : '') + fmt(gain, 1) : '—'); setTxt('oGainSub', ok && margin ? '증거금 대비 ' + pctTxt((gain / margin) * 100, 1) + ' · 수수료 포함' : '');
    setTxt('oRr', rr ? fmt(rr, 2) + ' : 1' : '—'); setTxt('oRrSub', rr >= 2 ? '좋아요, 2 이상' : rr > 0 ? '2 미만, TP 재검토' : 'TP 확인');
    setTxt('oLiq', ok ? fmt(liq, 1) : '—');
    let msg = 'SL이 청산가보다 먼저 닿아요. 이 레버리지는 안전해요.', c = ['#143326', '#5fe0a8'];
    if (!ok) { msg = long ? '롱이면 SL이 진입가보다 낮아야 해요.' : '숏이면 SL이 진입가보다 높아야 해요.'; c = ['#3a1820', '#ff8a98']; }
    else if (liqFirst) { msg = '청산가가 SL보다 먼저 와요. 레버리지를 ' + maxL + 'x 이하로 낮추세요.'; c = ['#3a1820', '#ff8a98']; }
    else if (margin > bal) { msg = '격리 증거금이 잔고보다 커요. 레버리지를 올리거나 SL 폭을 넓히세요.'; c = ['#3a2a12', '#ffb257']; }
    else if (L > maxL * 0.8) { msg = '청산가가 SL에 가까워요. 슬리피지를 생각하면 레버리지를 조금 낮추는 게 좋아요.'; c = ['#3a2a12', '#ffb257']; }
    const a = $('oAlert'); a.textContent = msg; a.style.background = c[0]; a.style.color = c[1];
    const marks = $('oMarks'); marks.replaceChildren(el('div', { class: 'track' }));
    if (ok) {
      const pts = [['청산', liq, '#f6465d'], ['SL', SL, '#ff8a98'], ['진입', E, '#e8ecf1'], ['TP', TP, '#2ebd85']].filter((p) => p[1] > 0);
      const lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1])), span = hi - lo || 1;
      pts.forEach((p) => marks.append(el('div', { class: 'mk', style: 'left:' + (6 + ((p[1] - lo) / span) * 88).toFixed(1) + '%' },
        el('i', { style: 'background:' + p[2] }), el('span', { class: 'num' }, p[0] + ' ' + fmt(p[1])))));
    }
  }

  // ---------- boot ----------
  route();
  initChart();
  paintStatus();
  mountNq();
  mountNqQuote();
  calc();
  renderPlan();
  refreshData(true);
  startOkx();
  startUpbit();
  setInterval(() => refreshData(false), 60000);
  setInterval(refreshSignals, 300000);
  setInterval(() => setTxt('nqSession', nySession()), 30000);
}
