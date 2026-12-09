# BIV · Btc InVesting

비트코인 선물 트레이더용 개인 대시보드. 공개 시세만 쓰고 거래소 계정은 연결하지 않아요.

- **실시간 (브라우저에서 직접)**: OKX 웹소켓(BTC-USDT 무기한 가격·펀딩비·미결제약정), 업비트 웹소켓(USDT/원)
- **약 10분 간격 (GitHub Actions)**: 나스닥100 선물, VIX, 원/달러, 달러/엔, 달러 인덱스, 미·일 10년물 금리, 코인·미국주식 공포탐욕 지수, 엔캐리 청산 점수, BTC 캔들 백업
- **차트**: BTC는 lightweight-charts(목표가·손절가 선 표시), 나스닥100은 TradingView 위젯
- **리스크 계산기**: 격리(Isolated) 마진 전용

## 구조
- `site/` — 배포되는 정적 사이트 (`index.html`, `app.js`, `style.css`)
- `site/data/briefing.json` — 핫이슈·일정 (아침 브리핑이 갱신)
- `scripts/fetch-data.mjs` — 지표 수집 → `site/data/market.json` 생성
- `.github/workflows/biv.yml` — 10분마다 수집 후 GitHub Pages로 배포

## 처음 한 번 설정
저장소 Settings → Pages → Build and deployment → Source를 **GitHub Actions**로 선택.

목표가·손절가와 계산기 입력값은 각자 브라우저에만 저장돼요.
