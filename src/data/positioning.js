// src/data/positioning.js
// POSITIONING DATA — Axe 2 quantique : positionnement collectif (qui est long, qui est short).
//
// Fournit :
//   1. OI delta vs analyse precedente (4h glissant typique)
//   2. Funding trend (current vs precedent)
//   3. Long/Short ratio Binance (public, sans cle)
//
// L'idee : quand le positionnement est extreme, la branche probable de la
// distribution est SOUVENT contraire (les majoritaires se font fader).
// Quand le positionnement est neutre, on retombe sur les autres signaux.

'use strict';

const axios = require('axios');

const HL_INFO = 'https://api.hyperliquid.xyz/info';

// ─── 1bis. OI delta vs ~4h et ~24h (depuis la DB analyses) ───────────────────
// Utilise le snapshot DB le plus proche du timestamp cible (now - 4h ou now - 24h).
function getOiDeltaWindows() {
  try {
    const { getDb } = require('../brain/memory');
    const db = getDb();

    // Snapshot le plus recent
    const cur = db.prepare(`
      SELECT raw_data, created_at FROM analyses ORDER BY id DESC LIMIT 1
    `).get();
    if (!cur) return null;
    const curRaw = JSON.parse(cur.raw_data || '{}');
    const curOi = parseFloat(curRaw.openInterest?.openInterestBTC);
    if (!Number.isFinite(curOi) || curOi <= 0) return null;

    function findClosestSnapshot(targetTsMs) {
      // Convertit created_at SQLite (UTC, "YYYY-MM-DD HH:MM:SS") en timestamp ms
      const rows = db.prepare(`
        SELECT raw_data, created_at,
               ABS(strftime('%s', created_at) * 1000 - ?) AS dist_ms
        FROM analyses
        ORDER BY dist_ms ASC
        LIMIT 1
      `).all(targetTsMs);
      return rows[0] || null;
    }

    function deltaFromTarget(targetTsMs) {
      const snap = findClosestSnapshot(targetTsMs);
      if (!snap) return null;
      const raw = JSON.parse(snap.raw_data || '{}');
      const oi = parseFloat(raw.openInterest?.openInterestBTC);
      if (!Number.isFinite(oi) || oi <= 0) return null;
      const distHours = Math.round((snap.dist_ms / 3600000) * 10) / 10;
      return {
        snapshot_at: snap.created_at,
        snapshot_age_h: distHours,
        oi_btc: oi,
        delta_btc: Math.round((curOi - oi) * 100) / 100,
        delta_pct: Math.round(((curOi - oi) / oi) * 10000) / 100
      };
    }

    const now = Date.now();
    return {
      oi_cur_btc: curOi,
      window_4h: deltaFromTarget(now - 4 * 3600 * 1000),
      window_24h: deltaFromTarget(now - 24 * 3600 * 1000)
    };
  } catch (e) {
    return { error: e.message };
  }
}

// ─── 1ter. Funding rate trend 24h (Hyperliquid fundingHistory) ───────────────
async function getFundingTrend24h() {
  try {
    const now = Date.now();
    const start = now - 24 * 3600 * 1000;
    const r = await axios.post(HL_INFO, {
      type: 'fundingHistory',
      coin: 'BTC',
      startTime: start,
      endTime: now
    }, { timeout: 10000 });
    const data = Array.isArray(r.data) ? r.data : [];
    if (data.length === 0) return null;

    const rates = data.map(x => parseFloat(x.fundingRate)).filter(Number.isFinite);
    if (rates.length === 0) return null;

    const cur = rates[rates.length - 1];
    const oldest = rates[0];
    const mean = rates.reduce((s, x) => s + x, 0) / rates.length;
    const max = Math.max(...rates);
    const min = Math.min(...rates);
    const delta = cur - oldest;

    // Annualised : funding 1h x 24 x 365 x 100 = pct annuel
    const curAnnPct = cur * 24 * 365 * 100;
    const meanAnnPct = mean * 24 * 365 * 100;

    let trend;
    if (Math.abs(delta) < 1e-6) trend = 'FLAT';
    else if (delta > 0 && cur > 0) trend = 'RISING';
    else if (delta < 0 && cur < 0) trend = 'FALLING';
    else if (delta > 0) trend = 'RECOVERING'; // negatif -> moins negatif
    else trend = 'COOLING'; // positif -> moins positif

    let extreme = null;
    if (Math.abs(curAnnPct) > 30) extreme = curAnnPct > 0 ? 'EXTREME_LONG_BIAS' : 'EXTREME_SHORT_BIAS';
    else if (Math.abs(curAnnPct) > 15) extreme = curAnnPct > 0 ? 'ELEVATED_LONG_BIAS' : 'ELEVATED_SHORT_BIAS';

    return {
      n_samples: rates.length,
      current: cur,
      current_annualized_pct: Math.round(curAnnPct * 100) / 100,
      mean_24h: mean,
      mean_24h_annualized_pct: Math.round(meanAnnPct * 100) / 100,
      max_24h: max,
      min_24h: min,
      delta_24h: delta,
      trend,
      extreme
    };
  } catch (e) {
    return { error: e.message };
  }
}

// ─── 1. OI / funding delta vs analyse precedente ─────────────────────────────
// On lit la table analyses pour recuperer les valeurs T-1 et calculer le delta.
function getPositioningDelta() {
  try {
    const { getDb } = require('../brain/memory');
    const db = getDb();
    const rows = db.prepare(`
      SELECT raw_data, created_at FROM analyses
      ORDER BY id DESC LIMIT 2
    `).all();
    if (rows.length < 2) return null;

    // rows[0] = plus recent (= probablement le run en cours s'il a deja sauve, sinon T-1)
    // rows[1] = run encore plus ancien
    // Pour eviter l'auto-comparaison, on prend [1] et [0] (les 2 plus recents
    // disponibles avant le run en cours).
    const prev = JSON.parse(rows[1].raw_data || '{}');
    const cur = JSON.parse(rows[0].raw_data || '{}');

    const prevOi = parseFloat(prev.openInterest?.openInterestBTC);
    const curOi = parseFloat(cur.openInterest?.openInterestBTC);
    const prevFunding = parseFloat(prev.openInterest?.fundingRate);
    const curFunding = parseFloat(cur.openInterest?.fundingRate);

    let oiDelta = null;
    let oiDeltaPct = null;
    if (Number.isFinite(prevOi) && Number.isFinite(curOi) && prevOi > 0) {
      oiDelta = curOi - prevOi;
      oiDeltaPct = ((curOi - prevOi) / prevOi) * 100;
    }

    let fundingDelta = null;
    if (Number.isFinite(prevFunding) && Number.isFinite(curFunding)) {
      fundingDelta = curFunding - prevFunding;
    }

    return {
      oi_prev_btc: Number.isFinite(prevOi) ? prevOi : null,
      oi_cur_btc: Number.isFinite(curOi) ? curOi : null,
      oi_delta_btc: oiDelta != null ? Math.round(oiDelta * 100) / 100 : null,
      oi_delta_pct: oiDeltaPct != null ? Math.round(oiDeltaPct * 100) / 100 : null,
      funding_prev: Number.isFinite(prevFunding) ? prevFunding : null,
      funding_cur: Number.isFinite(curFunding) ? curFunding : null,
      funding_delta: fundingDelta,
      prev_analysis_at: rows[1].created_at
    };
  } catch (e) {
    return { error: e.message };
  }
}

// ─── 2. Long/Short ratio OKX (public, gratuit, pas de cle, pas geo-bloque) ───
// Note : on utilise OKX et non Binance car Binance est geo-bloque depuis le VPS.
// L'endpoint OKX retourne un array de [timestamp_ms, longShortRatio] (ratio comptes).
async function getOkxLongShortRatio() {
  try {
    const url = 'https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio';
    const r = await axios.get(url, {
      params: { ccy: 'BTC', period: '5m' },
      timeout: 5000
    });
    const data = r.data?.data;
    if (!Array.isArray(data) || data.length === 0) return null;

    // data[0] = plus recent. On compare au point ~4h en arriere (5m * 48 = 4h).
    const curRow = data[0];
    const prevIdx = Math.min(48, data.length - 1);
    const prevRow = prevIdx > 0 ? data[prevIdx] : null;

    const longShortRatio = parseFloat(curRow[1]);
    if (!Number.isFinite(longShortRatio)) return null;

    // OKX donne le ratio long/short directement, on derive long_pct / short_pct.
    // Si ratio = L/S et L+S = 100%, alors L = ratio/(1+ratio), S = 1/(1+ratio).
    const longPct = (longShortRatio / (1 + longShortRatio)) * 100;
    const shortPct = (1 / (1 + longShortRatio)) * 100;

    let interpretation;
    if (longShortRatio > 2.0) interpretation = 'EXTREME_LONG (faille contrarian SHORT exploitable)';
    else if (longShortRatio > 1.5) interpretation = 'CROWDED_LONG (majorite long, contrarian possible)';
    else if (longShortRatio < 0.5) interpretation = 'EXTREME_SHORT (faille contrarian LONG exploitable)';
    else if (longShortRatio < 0.7) interpretation = 'CROWDED_SHORT (majorite short, contrarian possible)';
    else interpretation = 'NEUTRAL';

    const ratioPrev = prevRow ? parseFloat(prevRow[1]) : null;
    return {
      source: 'OKX',
      ratio: Math.round(longShortRatio * 1000) / 1000,
      long_pct: Math.round(longPct * 10) / 10,
      short_pct: Math.round(shortPct * 10) / 10,
      ratio_prev: ratioPrev,
      delta: ratioPrev != null ? Math.round((longShortRatio - ratioPrev) * 1000) / 1000 : null,
      interpretation,
      timestamp: parseInt(curRow[0], 10)
    };
  } catch (e) {
    return { error: e.message };
  }
}

// ─── 3. Wrapper qui combine tout ─────────────────────────────────────────────
async function getPositioningData() {
  const [delta, lsRatio, fundingTrend] = await Promise.all([
    Promise.resolve(getPositioningDelta()),
    getOkxLongShortRatio(),
    getFundingTrend24h()
  ]);
  const oiWindows = getOiDeltaWindows();
  return {
    delta_vs_prev_run: delta,
    oi_windows: oiWindows,
    funding_trend_24h: fundingTrend,
    long_short_ratio: lsRatio
  };
}

module.exports = {
  getPositioningData,
  getPositioningDelta,
  getOiDeltaWindows,
  getFundingTrend24h,
  getOkxLongShortRatio
};
