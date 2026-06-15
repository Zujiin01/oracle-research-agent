const axios = require('axios');

// CoinGecko (free, no key) for derivatives data
// Binance futures blocked from this VPS (451), so we use Bybit + OKX as alternatives

async function getFundingRate() {
  try {
    const { data } = await axios.get('https://api.bybit.com/v5/market/tickers', {
      params: { category: 'linear', symbol: 'BTCUSDT' },
      timeout: 8000
    });
    const ticker = data?.result?.list?.[0];
    if (ticker?.fundingRate) return parseFloat(ticker.fundingRate);
  } catch {}
  // Fallback: CoinGecko
  try {
    const { data } = await axios.get('https://api.coingecko.com/api/v3/derivatives', { timeout: 8000 });
    const btcPerp = data.find(d => d.symbol === 'BTCUSDT' || d.symbol === 'BTC/USDT');
    if (btcPerp) return parseFloat(btcPerp.funding_rate) || null;
  } catch {}
  return null;
}

async function getOpenInterest() {
  try {
    const { data } = await axios.get('https://api.bybit.com/v5/market/open-interest', {
      params: { category: 'linear', symbol: 'BTCUSDT', intervalTime: '1h', limit: 1 },
      timeout: 8000
    });
    const oi = data?.result?.list?.[0]?.openInterest;
    if (oi) return parseFloat(oi);
  } catch {}
  // Fallback: CoinGecko
  try {
    const { data } = await axios.get('https://api.coingecko.com/api/v3/derivatives/exchanges/binance_futures', { timeout: 8000 });
    return data.open_interest_btc || null;
  } catch {}
  return null;
}

async function getLongShortRatio() {
  // Try Bybit L/S ratio (free, no key)
  try {
    const { data } = await axios.get('https://api.bybit.com/v5/market/account-ratio', {
      params: { category: 'linear', symbol: 'BTCUSDT', period: '1h', limit: 1 },
      timeout: 8000
    });
    const row = data?.result?.list?.[0];
    if (row?.buyRatio) {
      const buyRatio = parseFloat(row.buyRatio);
      const sellRatio = parseFloat(row.sellRatio);
      return {
        source: 'bybit',
        long_pct: (buyRatio * 100).toFixed(1),
        short_pct: (sellRatio * 100).toFixed(1),
        ratio: (buyRatio / sellRatio).toFixed(3)
      };
    }
  } catch {}
  // Fallback: OKX (free, no key)
  try {
    const { data } = await axios.get('https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio', {
      params: { ccy: 'BTC', period: '1H' },
      timeout: 8000
    });
    const row = data?.data?.[0];
    if (row) {
      const ratio = parseFloat(row[1]);
      const longPct = (ratio / (1 + ratio) * 100).toFixed(1);
      const shortPct = (100 - parseFloat(longPct)).toFixed(1);
      return {
        source: 'okx',
        long_pct: longPct,
        short_pct: shortPct,
        ratio: ratio.toFixed(3)
      };
    }
  } catch {}
  return null;
}

async function getOnchainData() {
  const [fundingRate, openInterest, longShortRatio] = await Promise.all([
    getFundingRate(),
    getOpenInterest(),
    getLongShortRatio()
  ]);

  const result = { fundingRate, openInterest, longShortRatio, topTraderRatio: null };
  if (!longShortRatio) result.note = 'L/S ratio unavailable (Bybit + OKX both failed)';
  return result;
}

module.exports = { getOnchainData };
