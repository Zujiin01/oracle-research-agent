// src/brain/patternDetector.js — Phase 4
// Détecte des patterns récurrents dans les trades historiques pour en extraire
// des règles candidates ("Quand X → Y avec WR Z%"). Ne s'occupe PAS de la
// validation : génère seulement des candidates qui partent en backtest derrière.
//
// Approche : groupe les trades par dimensions critiques (direction, regime,
// quality, confidence_bucket, close_reason) et cherche des sous-groupes où
// le win rate est significativement supérieur (ou inférieur) au baseline.

'use strict';

const { getDb } = require('./memory');

const MIN_GROUP_SIZE = 5;        // taille minimum d'un groupe pour considérer un pattern
const WR_DELTA_THRESHOLD = 10;   // delta % vs baseline pour qu'un pattern soit "intéressant"

// Buckets de confidence (range)
function bucketConfidence(c) {
  if (c == null) return 'unknown';
  if (c >= 80) return '80+';
  if (c >= 70) return '70-79';
  if (c >= 60) return '60-69';
  return '<60';
}

// Charge tous les trades non-bug clôturés
function loadTrades() {
  const db = getDb();
  return db.prepare(`
    SELECT id, direction, leverage, confidence, pnl_usd, close_reason, reasoning,
           created_at, closed_at
    FROM trades
    WHERE status = 'closed' AND (is_bug IS NULL OR is_bug = 0)
    ORDER BY id ASC
  `).all();
}

// Charge le contexte historique enrichi (jointure avec historical_context)
function loadEnrichedTrades() {
  const db = getDb();
  return db.prepare(`
    SELECT t.id, t.direction, t.confidence, t.pnl_usd, t.close_reason,
           t.created_at, t.closed_at,
           hc.context_text, hc.metadata_json
    FROM trades t
    LEFT JOIN historical_context hc ON hc.type = 'trade' AND hc.ref_id = t.id
    WHERE t.status = 'closed' AND (t.is_bug IS NULL OR t.is_bug = 0)
    ORDER BY t.id ASC
  `).all().map(r => ({
    ...r,
    metadata: (() => { try { return JSON.parse(r.metadata_json || '{}'); } catch { return {}; } })()
  }));
}

// Calcule baseline win rate sur l'ensemble des trades
function computeBaseline(trades) {
  if (trades.length === 0) return null;
  const wins = trades.filter(t => t.pnl_usd > 0).length;
  return parseFloat((wins / trades.length * 100).toFixed(1));
}

// Stats sur un groupe
function groupStats(group) {
  if (group.length === 0) return null;
  const wins = group.filter(t => t.pnl_usd > 0).length;
  const totalPnl = group.reduce((s, t) => s + (t.pnl_usd || 0), 0);
  const winRate = wins / group.length;
  const avgPnl = totalPnl / group.length;
  // Expectancy approximée
  const winners = group.filter(t => t.pnl_usd > 0);
  const losers = group.filter(t => t.pnl_usd <= 0);
  const avgWin = winners.length > 0 ? winners.reduce((s, t) => s + t.pnl_usd, 0) / winners.length : 0;
  const avgLoss = losers.length > 0 ? Math.abs(losers.reduce((s, t) => s + t.pnl_usd, 0) / losers.length) : 0;
  const expectancy = (winRate * avgWin) - ((1 - winRate) * avgLoss);
  return {
    n: group.length,
    wins,
    win_rate_pct: parseFloat((winRate * 100).toFixed(1)),
    avg_pnl: parseFloat(avgPnl.toFixed(4)),
    expectancy: parseFloat(expectancy.toFixed(4)),
    total_pnl: parseFloat(totalPnl.toFixed(2))
  };
}

// Génère les candidates rules
function detectCandidates() {
  const trades = loadEnrichedTrades();
  const baseline = computeBaseline(trades);

  if (trades.length < MIN_GROUP_SIZE) {
    return {
      candidates: [],
      baseline,
      total_trades: trades.length,
      reason: `pas assez de trades (${trades.length} < ${MIN_GROUP_SIZE})`
    };
  }

  const candidates = [];

  // ── Dimension 1 : direction × confidence_bucket ──
  const dimensions = [];

  // Group by direction
  for (const dir of ['LONG', 'SHORT']) {
    const sub = trades.filter(t => t.direction === dir);
    if (sub.length >= MIN_GROUP_SIZE) {
      dimensions.push({
        condition: { direction: dir },
        group: sub,
        label: `direction=${dir}`
      });
    }
  }

  // Group by confidence bucket
  const byConf = {};
  for (const t of trades) {
    const b = bucketConfidence(t.confidence);
    if (!byConf[b]) byConf[b] = [];
    byConf[b].push(t);
  }
  for (const [bucket, sub] of Object.entries(byConf)) {
    if (sub.length >= MIN_GROUP_SIZE) {
      dimensions.push({
        condition: { confidence_bucket: bucket },
        group: sub,
        label: `confidence=${bucket}`
      });
    }
  }

  // Group by direction × confidence
  for (const dir of ['LONG', 'SHORT']) {
    for (const [bucket, _] of Object.entries(byConf)) {
      const sub = trades.filter(t => t.direction === dir && bucketConfidence(t.confidence) === bucket);
      if (sub.length >= MIN_GROUP_SIZE) {
        dimensions.push({
          condition: { direction: dir, confidence_bucket: bucket },
          group: sub,
          label: `direction=${dir} & conf=${bucket}`
        });
      }
    }
  }

  // Group by close_reason (pour détecter "ce setup finit toujours en SL")
  const byReason = {};
  for (const t of trades) {
    const r = t.close_reason || 'unknown';
    if (!byReason[r]) byReason[r] = [];
    byReason[r].push(t);
  }
  for (const [reason, sub] of Object.entries(byReason)) {
    if (sub.length >= MIN_GROUP_SIZE) {
      dimensions.push({
        condition: { close_reason: reason },
        group: sub,
        label: `close_reason=${reason}`
      });
    }
  }

  // Évalue chaque dimension
  for (const d of dimensions) {
    const stats = groupStats(d.group);
    if (!stats) continue;

    const delta = stats.win_rate_pct - baseline;
    const isInteresting = Math.abs(delta) >= WR_DELTA_THRESHOLD;
    if (!isInteresting) continue;

    // Génère une action en fonction du signe du delta
    const action = delta > 0
      ? { confidence_boost: Math.round(delta / 5), bias: '+0.2', reason: 'positive_pattern' }
      : { confidence_penalty: Math.round(-delta / 5), bias: '-0.3', reason: 'negative_pattern' };

    candidates.push({
      label: d.label,
      condition: d.condition,
      action,
      stats,
      delta_vs_baseline: parseFloat(delta.toFixed(1)),
      detected_at: new Date().toISOString()
    });
  }

  return { candidates, baseline, total_trades: trades.length };
}

module.exports = {
  detectCandidates,
  loadEnrichedTrades,
  computeBaseline,
  groupStats,
  bucketConfidence,
  MIN_GROUP_SIZE,
  WR_DELTA_THRESHOLD
};
