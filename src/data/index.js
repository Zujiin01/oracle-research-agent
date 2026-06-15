const { getPriceData } = require('./price');
const { getOnchainData } = require('./onchain');
const { getNewsData } = require('./news');
const { getMacroData } = require('./macro');
const { getSentimentData } = require('./sentiment');
const { getOrderBookData, detectSpoofing } = require('./orderbook');
const { getVolumeDelta } = require('./volumedelta');
const { getOpenInterestData } = require('./openinterest');
const { getMarketCorrelation } = require('./correlation');
const { getPositioningData } = require('./positioning');

const STALE_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes

// V6 Item 4: Session-aware logic — retourne la session actuelle et les heures avant la prochaine
function getMarketSession() {
  const now = new Date();
  const hour = now.getUTCHours() + now.getUTCMinutes() / 60;
  // Sessions en UTC (BTC trade 24/7 mais liquidite suit les sessions forex)
  let session, nextChangeHour;
  if (hour >= 0 && hour < 8) { session = 'ASIA'; nextChangeHour = 8; }
  else if (hour >= 8 && hour < 13) { session = 'LONDON'; nextChangeHour = 13; }
  else if (hour >= 13 && hour < 21) { session = 'NEW_YORK'; nextChangeHour = 21; }
  else { session = 'CLOSE'; nextChangeHour = 24; }
  const hoursUntilNext = parseFloat((nextChangeHour - hour).toFixed(2));
  return { session, hours_until_next: hoursUntilNext, utc_hour: parseFloat(hour.toFixed(2)) };
}

async function fetchWithTimestamp(name, fetchFn) {
  const t0 = Date.now();
  try {
    const data = await fetchFn();
    return { ...data, _source: name, _fetchedAt: Date.now(), _fetchMs: Date.now() - t0 };
  } catch (err) {
    return { error: err.message, _source: name, _fetchedAt: null, _fetchMs: Date.now() - t0 };
  }
}

async function gatherAllData() {
  const startTime = Date.now();

  const [price, onchain, news, macro, sentiment, orderbook, volumeDelta, openInterest, correlation, positioning] = await Promise.all([
    fetchWithTimestamp('price', getPriceData),
    fetchWithTimestamp('onchain', getOnchainData),
    fetchWithTimestamp('news', getNewsData),
    fetchWithTimestamp('macro', getMacroData),
    fetchWithTimestamp('sentiment', getSentimentData),
    fetchWithTimestamp('orderbook', getOrderBookData),
    fetchWithTimestamp('volumeDelta', getVolumeDelta),
    fetchWithTimestamp('openInterest', getOpenInterestData),
    fetchWithTimestamp('correlation', getMarketCorrelation),
    fetchWithTimestamp('positioning', getPositioningData)
  ]);

  // Check staleness — sources that errored or took too long (correlation not critical)
  const sources = [price, onchain, news, macro, sentiment, orderbook, volumeDelta, openInterest];
  const stale = sources.filter(s => !s._fetchedAt || s.error);
  const staleNames = stale.map(s => s._source);

  if (staleNames.length > 0) {
    console.log(`[DATA] Stale/failed sources (${staleNames.length}): ${staleNames.join(', ')}`);
  }

  return {
    timestamp: new Date().toISOString(),
    fetch_time_ms: Date.now() - startTime,
    price,
    onchain,
    news,
    macro,
    sentiment,
    orderbook,
    volumeDelta,
    openInterest,
    correlation,
    positioning,
    spoofing: detectSpoofing(orderbook.bidWalls || [], orderbook.askWalls || [], volumeDelta),
    market_session: getMarketSession(),
    _staleSources: staleNames,
    _staleCount: staleNames.length
  };
}

module.exports = { gatherAllData, getMarketSession };
