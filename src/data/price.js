const axios = require('axios');
const { RSI, MACD, EMA, BollingerBands, ATR } = require('technicalindicators');

const BINANCE_BASE = 'https://api.binance.us/api/v3';

async function getPrice() {
  const { data } = await axios.get(`${BINANCE_BASE}/ticker/price`, {
    params: { symbol: 'BTCUSD' }
  });
  return parseFloat(data.price);
}

async function getOHLCV(interval = '1h', limit = 200) {
  const { data } = await axios.get(`${BINANCE_BASE}/klines`, {
    params: { symbol: 'BTCUSD', interval, limit }
  });
  return data.map(c => ({
    time: c[0],
    open: parseFloat(c[1]),
    high: parseFloat(c[2]),
    low: parseFloat(c[3]),
    close: parseFloat(c[4]),
    volume: parseFloat(c[5])
  }));
}

function calcIndicators(candles) {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);

  const rsi = RSI.calculate({ values: closes, period: 14 });
  const macd = MACD.calculate({
    values: closes,
    fastPeriod: 12,
    slowPeriod: 26,
    signalPeriod: 9,
    SimpleMAOscillator: false,
    SimpleMASignal: false
  });
  const ema20 = EMA.calculate({ values: closes, period: 20 });
  const ema50 = EMA.calculate({ values: closes, period: 50 });
  const ema200 = EMA.calculate({ values: closes, period: 200 });
  const bb = BollingerBands.calculate({ values: closes, period: 20, stdDev: 2 });

  return {
    rsi: rsi[rsi.length - 1],
    macd: macd[macd.length - 1],
    ema: {
      ema20: ema20[ema20.length - 1],
      ema50: ema50[ema50.length - 1],
      ema200: ema200[ema200.length - 1]
    },
    bollingerBands: bb[bb.length - 1]
  };
}

function findSupportResistance(candles) {
  const levels = [];
  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    // Swing high
    if (c.high > candles[i-1].high && c.high > candles[i-2].high &&
        c.high > candles[i+1].high && c.high > candles[i+2].high) {
      levels.push({ type: 'resistance', price: c.high, time: c.time });
    }
    // Swing low
    if (c.low < candles[i-1].low && c.low < candles[i-2].low &&
        c.low < candles[i+1].low && c.low < candles[i+2].low) {
      levels.push({ type: 'support', price: c.low, time: c.time });
    }
  }
  // Return 3 most recent of each
  const resistances = levels.filter(l => l.type === 'resistance').slice(-3);
  const supports = levels.filter(l => l.type === 'support').slice(-3);
  return { resistances, supports };
}

function detectStructure(candles) {
  const recent = candles.slice(-20);
  const highs = [];
  const lows = [];

  for (let i = 2; i < recent.length - 2; i++) {
    if (recent[i].high > recent[i-1].high && recent[i].high > recent[i+1].high) {
      highs.push(recent[i].high);
    }
    if (recent[i].low < recent[i-1].low && recent[i].low < recent[i+1].low) {
      lows.push(recent[i].low);
    }
  }

  let structure = 'RANGING';
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs[highs.length - 1] > highs[highs.length - 2];
    const hl = lows[lows.length - 1] > lows[lows.length - 2];
    const lh = highs[highs.length - 1] < highs[highs.length - 2];
    const ll = lows[lows.length - 1] < lows[lows.length - 2];

    if (hh && hl) structure = 'UPTREND';
    else if (lh && ll) structure = 'DOWNTREND';
  }

  return structure;
}

function calcATR(candles, period = 14) {
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const closes = candles.map(c => c.close);
  const atrValues = ATR.calculate({ high: highs, low: lows, close: closes, period });
  return atrValues;
}

// V6 Item 5: Volatility Squeeze detection
// BB Width = (upper - lower) / middle. Si < 50% de la moyenne 20 jours -> squeeze.
function detectBollingerSqueeze(candles) {
  const closes = candles.map(c => c.close);
  const bbSeries = BollingerBands.calculate({ values: closes, period: 20, stdDev: 2 });
  if (bbSeries.length < 21) return null;
  const widths = bbSeries.map(b => (b.upper - b.lower) / b.middle);
  const current = widths[widths.length - 1];
  const last20 = widths.slice(-20);
  const avg20 = last20.reduce((a, b) => a + b, 0) / last20.length;
  const ratio = current / avg20;
  let intensity = 'NONE';
  if (ratio < 0.4) intensity = 'EXTREME';
  else if (ratio < 0.5) intensity = 'STRONG';
  else if (ratio < 0.7) intensity = 'MODERATE';
  return {
    detected: ratio < 0.5,
    bb_width_current: parseFloat(current.toFixed(5)),
    bb_width_avg20d: parseFloat(avg20.toFixed(5)),
    ratio: parseFloat(ratio.toFixed(3)),
    intensity
  };
}

// V6 Item 9: Equal Highs / Equal Lows detection (liquidity magnets)
// Trouve les niveaux touches 2+ fois (+/-0.15% tolerance) sur les derniers candles
function detectEqualLevels(candles, timeframeLabel, tolerancePct = 0.0015) {
  const lookback = Math.min(candles.length, 80);
  const recent = candles.slice(-lookback);
  const highs = recent.map(c => c.high);
  const lows = recent.map(c => c.low);

  function cluster(values, type) {
    const result = [];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      let matches = 1;
      for (let j = i + 1; j < values.length; j++) {
        if (Math.abs(values[j] - v) / v <= tolerancePct) matches++;
      }
      if (matches >= 2) {
        // Verifie qu'on n'a pas deja ajoute un niveau proche
        const exists = result.find(r => Math.abs(r.price - v) / r.price <= tolerancePct);
        if (!exists) result.push({ type, price: parseFloat(v.toFixed(2)), touches: matches, timeframe: timeframeLabel });
      }
    }
    return result.sort((a, b) => b.touches - a.touches).slice(0, 3);
  }

  return [...cluster(highs, 'EQH'), ...cluster(lows, 'EQL')];
}

function calcEMA200Slope(candles) {
  const closes = candles.map(c => c.close);
  const ema200Values = EMA.calculate({ values: closes, period: 200 });
  if (ema200Values.length < 11) return null;
  const ema200Now = ema200Values[ema200Values.length - 1];
  const ema200_10dAgo = ema200Values[ema200Values.length - 11];
  const slopePct = ((ema200Now - ema200_10dAgo) / ema200_10dAgo) * 100;
  return { ema200Now, ema200_10dAgo, slopePct: parseFloat(slopePct.toFixed(4)) };
}

async function getPriceData() {
  const [price, candles1m, candles3m, candles5m, candles1h, candles4h, candles1d] = await Promise.all([
    getPrice(),
    getOHLCV('1m', 30),
    getOHLCV('3m', 30),
    getOHLCV('5m', 50),
    getOHLCV('1h', 200),
    getOHLCV('4h', 200),
    getOHLCV('1d', 220)
  ]);

  const indicators1m = calcIndicators(candles1m);
  const indicators3m = calcIndicators(candles3m);
  const indicators5m = calcIndicators(candles5m);
  const indicators1h = calcIndicators(candles1h);
  const indicators4h = calcIndicators(candles4h);
  const indicators1d = calcIndicators(candles1d);
  const levels = findSupportResistance(candles1d);
  const structure = detectStructure(candles4h);

  // ATR on daily candles — current value + 7-day average
  const atrValues = calcATR(candles1d, 14);
  const atrCurrent = atrValues.length > 0 ? atrValues[atrValues.length - 1] : null;
  const atr7dSlice = atrValues.slice(-7);
  const atr7dAvg = atr7dSlice.length > 0 ? atr7dSlice.reduce((a, b) => a + b, 0) / atr7dSlice.length : null;

  // EMA200 slope (10-day comparison on daily)
  const ema200Slope = calcEMA200Slope(candles1d);

  // V6 Item 5: Bollinger squeeze (sur 1H pour reactivite)
  const squeeze = detectBollingerSqueeze(candles1h);

  // V6 Item 9: Equal Highs/Lows sur 4H et 1D
  const liquidityMagnets = [
    ...detectEqualLevels(candles4h, '4H'),
    ...detectEqualLevels(candles1d, '1D')
  ];

  return {
    price,
    timeframes: {
      '1m': indicators1m,
      '3m': indicators3m,
      '5m': indicators5m,
      '1h': indicators1h,
      '4h': indicators4h,
      '1d': indicators1d
    },
    levels,
    structure,
    atr: {
      current: atrCurrent ? parseFloat(atrCurrent.toFixed(2)) : null,
      avg7d: atr7dAvg ? parseFloat(atr7dAvg.toFixed(2)) : null
    },
    ema200Slope: ema200Slope,
    volatility_squeeze: squeeze,
    liquidity_magnets: liquidityMagnets
  };
}

module.exports = { getPriceData, getPrice, getOHLCV, calcATR };
