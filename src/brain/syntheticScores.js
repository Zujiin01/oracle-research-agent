// src/brain/syntheticScores.js — Phase 3
// Compresse la mémoire historique en 3 scores numériques que Sonnet peut consommer
// directement, sans avoir à parser du texte. Compact (~50 tokens vs ~225 pour la Phase 2).
//
// regime_score    : -1 (très bearish) à +1 (très bullish), modulé par market_activity
// macro_risk      :  0 (rien) à 1 (event imminent + window critique)
// historical_edge : -1 (setups similaires perdent) à +1 (setups similaires gagnent),
//                   pondéré par la similarity moyenne (matchs faibles → moins de poids)

'use strict';

const { findSimilarContext, getMarketRegime14d } = require('./historicalMemory');

// ─────────────────────────────────────────────────────────────────
// regime_score : -1 à +1
// ─────────────────────────────────────────────────────────────────

function computeRegimeScore(regime14d = null) {
  const r = regime14d || getMarketRegime14d();

  // Base : direction dominante sur 14j
  // LONG ratio - SHORT ratio normalisé sur (LONG + SHORT) — ignore les SKIP
  const longPct = parseInt(String(r.direction_distribution?.LONG || '0').replace('%', ''), 10);
  const shortPct = parseInt(String(r.direction_distribution?.SHORT || '0').replace('%', ''), 10);
  const total = longPct + shortPct;
  let base = 0;
  if (total > 0) base = (longPct - shortPct) / total; // -1 à +1

  // Modulateur : market_activity. Si FLAT/INSUFFICIENT, on atténue le signal
  // (pas assez de données pour être confiant dans la direction).
  const activityMultiplier = (() => {
    switch (r.market_activity) {
      case 'HIGH':              return 1.0;
      case 'MEDIUM':            return 0.8;
      case 'LOW':               return 0.5;
      case 'FLAT':              return 0.3;
      case 'INSUFFICIENT_DATA':
      default:                  return 0.4;
    }
  })();

  // Modulateur : si win rate récent élevé, on amplifie ; si bas, on atténue
  const winRate = r.win_rate_pct != null ? parseFloat(r.win_rate_pct) : null;
  let winRateMultiplier = 1.0;
  if (winRate != null && r.trades_closed >= 5) {
    if (winRate >= 60)      winRateMultiplier = 1.15;
    else if (winRate >= 40) winRateMultiplier = 1.0;
    else                    winRateMultiplier = 0.7;
  }

  let score = base * activityMultiplier * winRateMultiplier;
  // Clamp à [-1, +1]
  score = Math.max(-1, Math.min(1, score));

  // Description courte pour le grounding (Sonnet voit les chiffres mais 1 mot d'explication aide)
  let label;
  if (score >= 0.5)       label = 'STRONG_BULLISH';
  else if (score >= 0.2)  label = 'BULLISH_LEAN';
  else if (score >= -0.2) label = 'NEUTRAL';
  else if (score >= -0.5) label = 'BEARISH_LEAN';
  else                    label = 'STRONG_BEARISH';

  return {
    score: parseFloat(score.toFixed(2)),
    label,
    components: {
      base: parseFloat(base.toFixed(2)),
      activity: r.market_activity,
      activity_mult: activityMultiplier,
      win_rate: winRate,
      cycles: r.cycles_analyzed,
      trades_closed: r.trades_closed
    }
  };
}

// ─────────────────────────────────────────────────────────────────
// macro_risk : 0 à 1
// ─────────────────────────────────────────────────────────────────

function computeMacroRisk(marketData = {}) {
  const macro = marketData?.macro || {};
  const winState = macro?.window?.state || 'NORMAL';
  const eventToday = !!macro?.macro_event_today;
  const upcoming = macro?.upcoming_high_impact || [];

  // Base par window state
  let score = 0;
  let primary = null;
  switch (winState) {
    case 'PRE_EVENT_FREEZE':
      score = 0.85; primary = 'PRE_EVENT_FREEZE';
      break;
    case 'DEAD_ZONE':
      score = 0.75; primary = 'DEAD_ZONE';
      break;
    case 'POST_EVENT_TRADE':
      score = 0.60; primary = 'POST_EVENT_TRADE'; // post-event = volatile mais tradeable
      break;
    case 'NORMAL':
    default:
      score = 0;
      primary = 'NORMAL';
      break;
  }

  // Bonus si event today (en plus du window)
  if (eventToday && score < 0.4) score = 0.4;

  // Bonus si event high-impact dans les prochaines 24h
  // Cap à 0.5 si rien d'autre
  if (upcoming.length > 0 && score < 0.5) score = Math.max(score, 0.3 + 0.05 * upcoming.length);

  score = Math.max(0, Math.min(1, score));

  let label;
  if (score >= 0.7)      label = 'CRITICAL';
  else if (score >= 0.4) label = 'ELEVATED';
  else if (score >= 0.2) label = 'MODERATE';
  else                   label = 'LOW';

  return {
    score: parseFloat(score.toFixed(2)),
    label,
    components: {
      window_state: primary,
      event_today: eventToday,
      upcoming_count: upcoming.length
    }
  };
}

// ─────────────────────────────────────────────────────────────────
// historical_edge : -1 à +1
// Basé sur les top-K trades similaires pondérés par leur similarity
// ─────────────────────────────────────────────────────────────────

async function computeHistoricalEdge(queryText, { topK = 5, minSimilarity = 0.7 } = {}) {
  const similar = await findSimilarContext(queryText, { topK, includeWildcardTrade: false });
  // On ne garde que les trades pour le calcul d'edge
  const tradeMatches = similar.filter(c => c.type === 'trade' && c.metadata?.is_winner != null);

  if (tradeMatches.length === 0) {
    return {
      score: 0,
      label: 'NO_DATA',
      edge_confidence: 'LOW',
      components: { matches: 0, kept: 0, avg_similarity: null, win_rate: null }
    };
  }

  // Pondération : chaque trade contribue (is_winner ? +1 : -1) × similarity
  // Mais on filtre les similarités trop faibles (bruit)
  const weighted = tradeMatches.filter(c => c.similarity >= minSimilarity);
  if (weighted.length === 0) {
    return {
      score: 0,
      label: 'WEAK_SIGNAL',
      edge_confidence: 'LOW',
      components: {
        matches: tradeMatches.length,
        kept: 0,
        avg_similarity: parseFloat((tradeMatches.reduce((s, c) => s + c.similarity, 0) / tradeMatches.length).toFixed(2)),
        win_rate: null,
        note: `aucun match >= ${minSimilarity}`
      }
    };
  }

  let weightedSum = 0;
  let weightTotal = 0;
  let wins = 0;
  for (const c of weighted) {
    const sign = c.metadata.is_winner === 1 ? +1 : -1;
    weightedSum += sign * c.similarity;
    weightTotal += c.similarity;
    if (c.metadata.is_winner === 1) wins++;
  }
  const score = weightTotal > 0 ? weightedSum / weightTotal : 0;
  const winRate = wins / weighted.length;
  const avgSimilarity = weighted.reduce((s, c) => s + c.similarity, 0) / weighted.length;

  // Confidence floor : si on a moins de 3 matches, on tempère le signal
  let confAdjustedScore = score;
  if (weighted.length === 1) confAdjustedScore *= 0.5;
  else if (weighted.length === 2) confAdjustedScore *= 0.75;

  let label;
  if (confAdjustedScore >= 0.5)       label = 'STRONG_POSITIVE';
  else if (confAdjustedScore >= 0.2)  label = 'POSITIVE';
  else if (confAdjustedScore >= -0.2) label = 'NEUTRAL';
  else if (confAdjustedScore >= -0.5) label = 'NEGATIVE';
  else                                label = 'STRONG_NEGATIVE';

  // edge_confidence : à quel point le prior est solide, basé sur le nombre de matches gardés
  // LOW    : 1 match (trop fragile, presque aléatoire)
  // MEDIUM : 2-3 matches (signal indicatif)
  // HIGH   : 4+ matches (signal robuste)
  let edgeConfidence;
  if (weighted.length >= 4)      edgeConfidence = 'HIGH';
  else if (weighted.length >= 2) edgeConfidence = 'MEDIUM';
  else                            edgeConfidence = 'LOW';

  return {
    score: parseFloat(confAdjustedScore.toFixed(2)),
    label,
    edge_confidence: edgeConfidence,
    components: {
      matches: tradeMatches.length,
      kept: weighted.length,
      avg_similarity: parseFloat(avgSimilarity.toFixed(2)),
      win_rate: parseFloat(winRate.toFixed(2))
    },
    // Top 2 matchs en 1-liner pour grounding minimal (sans inonder le contexte)
    top_matches: weighted.slice(0, 2).map(c => ({
      similarity: c.similarity,
      direction: c.metadata?.direction,
      pnl_usd: c.metadata?.pnl_usd,
      close_reason: c.metadata?.close_reason
    }))
  };
}

// ─────────────────────────────────────────────────────────────────
// Helper : calcule les 3 scores en une passe
// ─────────────────────────────────────────────────────────────────

async function computeAllScores(marketData, queryText) {
  const regime14d = getMarketRegime14d();
  const regimeScore = computeRegimeScore(regime14d);
  const macroRisk = computeMacroRisk(marketData);
  const historicalEdge = await computeHistoricalEdge(queryText);
  return {
    regime_score: regimeScore,
    macro_risk: macroRisk,
    historical_edge: historicalEdge,
    regime_14d: regime14d
  };
}

module.exports = {
  computeRegimeScore,
  computeMacroRisk,
  computeHistoricalEdge,
  computeAllScores
};
