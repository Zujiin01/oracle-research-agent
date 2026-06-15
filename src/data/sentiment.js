const axios = require('axios');

async function getFearGreed() {
  try {
    const { data } = await axios.get('https://api.alternative.me/fng/?limit=1', {
      timeout: 5000
    });
    const fg = data.data[0];
    return {
      value: parseInt(fg.value),
      classification: fg.value_classification,
      timestamp: fg.timestamp
    };
  } catch {
    return { value: null, classification: 'unknown' };
  }
}

async function getWhaleAlerts() {
  const apiKey = process.env.WHALE_ALERT_API_KEY;

  if (!apiKey) {
    return { transactions: [], note: 'WHALE_ALERT_API_KEY not set' };
  }

  try {
    const since = Math.floor(Date.now() / 1000) - 3600; // Last hour
    const { data } = await axios.get('https://api.whale-alert.io/v1/transactions', {
      params: {
        api_key: apiKey,
        min_value: 1000000,
        currency: 'btc',
        start: since
      },
      timeout: 10000
    });

    const transactions = (data.transactions || []).slice(0, 5).map(tx => ({
      amount_usd: tx.amount_usd,
      amount_btc: tx.amount,
      from: tx.from?.owner_type || 'unknown',
      to: tx.to?.owner_type || 'unknown',
      timestamp: tx.timestamp
    }));

    return { transactions };
  } catch (err) {
    return { transactions: [], error: err.message };
  }
}

async function getSentimentData() {
  const [fearGreed, whaleAlerts] = await Promise.all([
    getFearGreed(),
    getWhaleAlerts()
  ]);

  return { fearGreed, whaleAlerts };
}

module.exports = { getSentimentData };
