const axios = require('axios');

const HL_API = 'https://api.hyperliquid.xyz';

// V5: Clusters de liquidation estimes depuis les wicks recents (5m candles, 24h)
// Hyperliquid n'expose pas les clusters via REST — on utilise les gros wicks comme proxy
// fiable (un wick significatif = une zone ou les liquidations ont eu lieu ou vont se produire)
async function estimateLiquidationClusters(markPrice) {
  try {
    const end = Date.now();
    const start = end - 24 * 3600 * 1000;
    const { data: candles } = await axios.post(`${HL_API}/info`, {
      type: 'candleSnapshot',
      req: { coin: 'BTC', interval: '5m', startTime: start, endTime: end }
    }, { timeout: 10000 });

    if (!Array.isArray(candles) || candles.length < 10) return [];

    // Pour chaque candle, mesurer la taille des wicks
    const wicks = [];
    for (const c of candles) {
      const o = parseFloat(c.o);
      const h = parseFloat(c.h);
      const l = parseFloat(c.l);
      const cl = parseFloat(c.c);
      const v = parseFloat(c.v || 0);
      const body = Math.abs(cl - o);
      const upperWick = h - Math.max(o, cl);
      const lowerWick = Math.min(o, cl) - l;
      // Wick significatif = > 2x la taille du corps ET > 0.15% du prix
      if (upperWick > body * 2 && upperWick > h * 0.0015) {
        wicks.push({ price: h, side: 'SHORT', strength: upperWick * v });
      }
      if (lowerWick > body * 2 && lowerWick > l * 0.0015) {
        wicks.push({ price: l, side: 'LONG', strength: lowerWick * v });
      }
    }

    // Garder les wicks a +/-5% du prix actuel
    const filtered = wicks.filter(w => {
      const dist = Math.abs((w.price - markPrice) / markPrice);
      return dist <= 0.05;
    });

    // Cluster: arrondir le prix au palier $50 pour grouper les wicks proches
    const clusters = {};
    for (const w of filtered) {
      const bucket = Math.round(w.price / 50) * 50;
      const key = `${bucket}-${w.side}`;
      if (!clusters[key]) clusters[key] = { price: bucket, side: w.side, strength: 0, count: 0 };
      clusters[key].strength += w.strength;
      clusters[key].count += 1;
    }

    // Top 6 clusters par force
    const top = Object.values(clusters)
      .sort((a, b) => b.strength - a.strength)
      .slice(0, 6)
      .map(c => ({
        price: c.price,
        side: c.side,
        wick_count: c.count,
        strength_score: Math.round(c.strength),
        distance_pct: parseFloat((((c.price - markPrice) / markPrice) * 100).toFixed(2))
      }));

    return top;
  } catch (err) {
    return [];
  }
}

async function getOpenInterestData() {
  const { data } = await axios.post(`${HL_API}/info`, {
    type: 'metaAndAssetCtxs'
  }, { timeout: 10000 });

  // BTC is asset index 0
  const btcCtx = data[1][0];

  const openInterest = parseFloat(btcCtx.openInterest);
  const funding = parseFloat(btcCtx.funding);
  const markPrice = parseFloat(btcCtx.markPx);
  const oraclePrice = parseFloat(btcCtx.oraclePx);
  const dayVolume = parseFloat(btcCtx.dayNtlVlm);
  const prevDayPrice = parseFloat(btcCtx.prevDayPx);
  const premium = parseFloat(btcCtx.premium);

  // OI in USD
  const oiUsd = openInterest * markPrice;

  // Price vs previous day
  const dayChangePct = prevDayPrice > 0 ? ((markPrice - prevDayPrice) / prevDayPrice * 100) : 0;

  // Funding annualized (funding is per 8h, so x3 x365)
  const fundingAnnualized = funding * 3 * 365 * 100;

  // V5: Liquidation clusters estimation (wick-based proxy)
  const liquidation_clusters = await estimateLiquidationClusters(markPrice);

  return {
    openInterestBTC: openInterest.toFixed(2),
    openInterestUSD: Math.round(oiUsd).toLocaleString(),
    fundingRate: funding.toFixed(8),
    fundingAnnualizedPct: fundingAnnualized.toFixed(2),
    markPrice: markPrice.toFixed(2),
    oraclePrice: oraclePrice.toFixed(2),
    premium: (premium * 100).toFixed(4),
    dayVolume: Math.round(dayVolume).toLocaleString(),
    dayChangePct: dayChangePct.toFixed(2),
    interpretation: {
      funding: funding > 0.0001 ? 'LONGS_PAY_SHORTS' : funding < -0.0001 ? 'SHORTS_PAY_LONGS' : 'NEUTRAL',
      premium: premium > 0.001 ? 'PREMIUM_HIGH' : premium < -0.001 ? 'DISCOUNT' : 'FAIR_VALUE'
    },
    liquidation_clusters,
    liquidation_clusters_note: 'Estimation basee sur wicks significatifs des 288 dernieres candles 5m (24h). Approximation — les vraies liquidations ne sont pas exposees par le REST Hyperliquid.'
  };
}

module.exports = { getOpenInterestData };
