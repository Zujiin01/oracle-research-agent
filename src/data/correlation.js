/**
 * V7 — DXY + S&P 500 Correlation Data
 * Sources gratuites: Yahoo Finance (via query API)
 */

const axios = require('axios');

const YAHOO_BASE = 'https://query1.finance.yahoo.com/v8/finance/chart';

async function fetchYahooQuote(symbol) {
  const { data } = await axios.get(`${YAHOO_BASE}/${symbol}`, {
    params: { interval: '1h', range: '2d' },
    headers: { 'User-Agent': 'Mozilla/5.0' },
    timeout: 10000
  });

  const result = data?.chart?.result?.[0];
  if (!result) throw new Error(`No data for ${symbol}`);

  const quotes = result.indicators?.quote?.[0];
  const timestamps = result.timestamp || [];

  if (!quotes || timestamps.length === 0) throw new Error(`Empty quotes for ${symbol}`);

  const closes = quotes.close.filter(c => c !== null);
  const current = closes[closes.length - 1];
  const prev1h = closes.length >= 2 ? closes[closes.length - 2] : current;
  const prev4h = closes.length >= 5 ? closes[closes.length - 5] : current;

  const change1h = ((current - prev1h) / prev1h) * 100;
  const change4h = ((current - prev4h) / prev4h) * 100;

  return { price: current, change1h, change4h };
}

async function getMarketCorrelation() {
  const result = {
    dxy: null,
    sp500: null,
    decoupling: false,
    btcImpact: 'NEUTRAL',
    error: null
  };

  try {
    // DXY = US Dollar Index
    const dxy = await fetchYahooQuote('DX-Y.NYB');
    result.dxy = {
      value: dxy.price,
      change1h: parseFloat(dxy.change1h.toFixed(3)),
      change4h: parseFloat(dxy.change4h.toFixed(3)),
      trend: dxy.change1h > 0.2 ? 'RISING' : dxy.change1h < -0.2 ? 'FALLING' : 'NEUTRAL'
    };

    // DXY rising strongly = bearish for BTC
    if (dxy.change1h > 0.3) result.btcImpact = 'BEARISH_BTC';
    else if (dxy.change1h < -0.3) result.btcImpact = 'BULLISH_BTC';
  } catch (err) {
    result.error = `DXY: ${err.message}`;
  }

  try {
    // S&P 500 futures (ES=F) or SPY ETF
    const sp = await fetchYahooQuote('ES=F').catch(() => fetchYahooQuote('SPY'));
    result.sp500 = {
      value: sp.price,
      change1h: parseFloat(sp.change1h.toFixed(3)),
      change4h: parseFloat(sp.change4h.toFixed(3)),
      trend: sp.change1h > 0.3 ? 'RISING' : sp.change1h < -0.3 ? 'FALLING' : 'NEUTRAL'
    };
  } catch (err) {
    result.error = (result.error ? result.error + ' | ' : '') + `S&P: ${err.message}`;
  }

  // Detect decoupling: DXY and S&P moving in same direction (unusual)
  // or BTC diverging from S&P (normally correlated)
  if (result.dxy && result.sp500) {
    const dxyUp = result.dxy.change1h > 0.2;
    const dxyDown = result.dxy.change1h < -0.2;
    const spUp = result.sp500.change1h > 0.3;
    const spDown = result.sp500.change1h < -0.3;

    // Normal: DXY up = S&P down, DXY down = S&P up
    // Decoupling: both same direction strongly
    if ((dxyUp && spUp) || (dxyDown && spDown)) {
      result.decoupling = true;
    }
  }

  return result;
}

module.exports = { getMarketCorrelation };
