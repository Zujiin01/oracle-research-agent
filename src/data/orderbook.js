const axios = require('axios');

const BINANCE_BASE = 'https://api.binance.us/api/v3';

async function getOrderBookData() {
  const { data } = await axios.get(`${BINANCE_BASE}/depth`, {
    params: { symbol: 'BTCUSD', limit: 20 },
    timeout: 10000
  });

  const bids = data.bids.map(([price, qty]) => [parseFloat(price), parseFloat(qty)]);
  const asks = data.asks.map(([price, qty]) => [parseFloat(price), parseFloat(qty)]);

  // Total bid/ask volume
  const totalBidVol = bids.reduce((sum, [, qty]) => sum + qty, 0);
  const totalAskVol = asks.reduce((sum, [, qty]) => sum + qty, 0);

  // Bid/Ask imbalance: >1 = buyers dominate, <1 = sellers dominate
  const imbalance = totalAskVol > 0 ? (totalBidVol / totalAskVol) : 1;

  // Find big walls (orders > 2x average size)
  const avgBidSize = totalBidVol / bids.length;
  const avgAskSize = totalAskVol / asks.length;

  const bidWalls = bids
    .filter(([, qty]) => qty > avgBidSize * 2)
    .map(([price, qty]) => ({ price, size_btc: qty, size_usd: Math.round(price * qty) }));

  const askWalls = asks
    .filter(([, qty]) => qty > avgAskSize * 2)
    .map(([price, qty]) => ({ price, size_btc: qty, size_usd: Math.round(price * qty) }));

  // Spread
  const bestBid = bids[0]?.[0] || 0;
  const bestAsk = asks[0]?.[0] || 0;
  const spread = bestAsk - bestBid;
  const spreadPct = bestBid > 0 ? ((spread / bestBid) * 100) : 0;

  return {
    bestBid,
    bestAsk,
    spread: spread.toFixed(2),
    spreadPct: spreadPct.toFixed(4),
    bidAskImbalance: imbalance.toFixed(3),
    totalBidVolBTC: totalBidVol.toFixed(4),
    totalAskVolBTC: totalAskVol.toFixed(4),
    bidWalls: bidWalls.slice(0, 3),
    askWalls: askWalls.slice(0, 3),
    interpretation: imbalance > 1.3 ? 'BUYERS_DOMINANT' : imbalance < 0.7 ? 'SELLERS_DOMINANT' : 'BALANCED'
  };
}

// V7: Spoofing Detection — compare current walls with previous snapshot
const fs = require('fs');
const path = require('path');
const WALLS_FILE = path.join(__dirname, '..', '..', 'data', 'prev_walls.json');

function loadPreviousWalls() {
  try {
    if (!fs.existsSync(WALLS_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(WALLS_FILE, 'utf8'));
    // Only use if < 30min old
    if (Date.now() - (data.timestamp || 0) > 30 * 60000) return null;
    return data;
  } catch { return null; }
}

function savePreviousWalls(bidWalls, askWalls) {
  fs.writeFileSync(WALLS_FILE, JSON.stringify({
    timestamp: Date.now(),
    bidWalls,
    askWalls
  }));
}

function detectSpoofing(currentBidWalls, currentAskWalls, volumeDelta) {
  const prev = loadPreviousWalls();
  savePreviousWalls(currentBidWalls, currentAskWalls);

  if (!prev) return { detected: false, reason: 'No previous snapshot' };

  const spoofed = [];

  // Check if big walls from previous snapshot disappeared without being consumed
  for (const prevWall of prev.bidWalls) {
    const stillExists = currentBidWalls.find(w => Math.abs(w.price - prevWall.price) < 10);
    if (!stillExists) {
      // Wall disappeared — was it consumed by volume or pulled (spoofed)?
      // If volume delta is bearish (sellers), wall was likely consumed
      // If volume delta is neutral/bullish, wall was likely pulled = spoof
      const deltaHint = volumeDelta?.cumulativeDelta24h;
      const likelyConsumed = deltaHint && deltaHint < -0.5; // bearish delta = wall consumed
      if (!likelyConsumed) {
        spoofed.push({ side: 'BID', price: prevWall.price, size_usd: prevWall.size_usd });
      }
    }
  }

  for (const prevWall of prev.askWalls) {
    const stillExists = currentAskWalls.find(w => Math.abs(w.price - prevWall.price) < 10);
    if (!stillExists) {
      const deltaHint = volumeDelta?.cumulativeDelta24h;
      const likelyConsumed = deltaHint && deltaHint > 0.5;
      if (!likelyConsumed) {
        spoofed.push({ side: 'ASK', price: prevWall.price, size_usd: prevWall.size_usd });
      }
    }
  }

  if (spoofed.length > 0) {
    return {
      detected: true,
      walls: spoofed,
      reason: `${spoofed.length} mur(s) fantome(s) detecte(s): ${spoofed.map(s => `${s.side} $${s.price}`).join(', ')}`
    };
  }

  return { detected: false };
}

module.exports = { getOrderBookData, detectSpoofing };
