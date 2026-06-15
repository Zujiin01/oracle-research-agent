const axios = require('axios');

const BINANCE_BASE = 'https://api.binance.us/api/v3';

async function getVolumeDelta() {
  // Get recent 1h candles with volume data
  const { data } = await axios.get(`${BINANCE_BASE}/klines`, {
    params: { symbol: 'BTCUSD', interval: '1h', limit: 24 },
    timeout: 10000
  });

  const candles = data.map(c => ({
    time: c[0],
    open: parseFloat(c[1]),
    high: parseFloat(c[2]),
    low: parseFloat(c[3]),
    close: parseFloat(c[4]),
    volume: parseFloat(c[5]),
    quoteVolume: parseFloat(c[7]),
    trades: parseInt(c[8]),
    takerBuyVolume: parseFloat(c[9]),
    takerBuyQuoteVolume: parseFloat(c[10])
  }));

  // Calculate delta per candle (taker buy - taker sell)
  const deltas = candles.map(c => {
    const buyVol = c.takerBuyVolume;
    const sellVol = c.volume - c.takerBuyVolume;
    const delta = buyVol - sellVol;
    return {
      delta: parseFloat(delta.toFixed(4)),
      buyPct: c.volume > 0 ? parseFloat(((buyVol / c.volume) * 100).toFixed(1)) : 50,
      volume: c.volume
    };
  });

  // Cumulative delta over last 24h
  const cumulativeDelta = deltas.reduce((sum, d) => sum + d.delta, 0);

  // Last 4 candles for recent trend
  const recent4h = deltas.slice(-4);
  const recentDelta = recent4h.reduce((sum, d) => sum + d.delta, 0);

  // Last candle
  const lastCandle = deltas[deltas.length - 1];

  // Average buy %
  const avgBuyPct = deltas.reduce((sum, d) => sum + d.buyPct, 0) / deltas.length;

  // Divergence detection: price up but delta negative = bearish divergence
  const priceChange = candles[candles.length - 1].close - candles[0].close;
  const priceTrend = priceChange > 0 ? 'UP' : priceChange < 0 ? 'DOWN' : 'FLAT';
  const deltaTrend = cumulativeDelta > 0 ? 'POSITIVE' : 'NEGATIVE';

  let divergence = 'NONE';
  if (priceTrend === 'UP' && deltaTrend === 'NEGATIVE') divergence = 'BEARISH_DIVERGENCE';
  if (priceTrend === 'DOWN' && deltaTrend === 'POSITIVE') divergence = 'BULLISH_DIVERGENCE';

  return {
    cumulativeDelta24h: parseFloat(cumulativeDelta.toFixed(4)),
    recentDelta4h: parseFloat(recentDelta.toFixed(4)),
    lastHourDelta: lastCandle.delta,
    lastHourBuyPct: lastCandle.buyPct,
    avgBuyPct24h: parseFloat(avgBuyPct.toFixed(1)),
    divergence,
    interpretation: avgBuyPct > 55 ? 'BUYERS_CONTROL' : avgBuyPct < 45 ? 'SELLERS_CONTROL' : 'NEUTRAL'
  };
}

module.exports = { getVolumeDelta };
