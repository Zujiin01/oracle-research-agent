// src/brain/ruleBacktester.js — Phase 4
// Valide une candidate rule en la rejouant sur l'historique disponible.
// SEUIL DE VALIDATION (strict, ChatGPT roadmap) :
//   - period_days >= 90 jours (HISTORIQUE_MINIMUM_JOURS)
//   - n_trades_matching >= 20
//   - win_rate_with_rule >= baseline_winrate + 5
//   - expectancy positive
// Tant que period_days < 90, le système est en STANDBY automatique : les
// candidates sont stockées et rejouées (dry-run) mais aucune n'est validée.

'use strict';

const { getDb } = require('./memory');
const { loadEnrichedTrades, computeBaseline, groupStats } = require('./patternDetector');

const HISTORIQUE_MINIMUM_JOURS = 90;
const N_TRADES_MIN_VALIDATION = 20;
const WR_DELTA_MIN_VALIDATION = 5;

// ─────────────────────────────────────────────────────────────────
// Récupère l'âge en jours du plus ancien trade non-bug
// ─────────────────────────────────────────────────────────────────
function getHistoryDays() {
  const db = getDb();
  const row = db.prepare(`
    SELECT CAST((julianday('now') - julianday(MIN(created_at))) AS INTEGER) AS days
    FROM trades
    WHERE (is_bug IS NULL OR is_bug = 0)
  `).get();
  return row?.days || 0;
}

// ─────────────────────────────────────────────────────────────────
// Évalue si un trade matche une condition (subset matching)
// ─────────────────────────────────────────────────────────────────
function tradeMatchesCondition(trade, condition) {
  const { bucketConfidence } = require('./patternDetector');
  if (condition.direction && trade.direction !== condition.direction) return false;
  if (condition.confidence_bucket && bucketConfidence(trade.confidence) !== condition.confidence_bucket) return false;
  if (condition.close_reason && trade.close_reason !== condition.close_reason) return false;
  if (condition.regime) {
    const md = trade.metadata || {};
    if (md.regime && md.regime !== condition.regime) return false;
  }
  return true;
}

// ─────────────────────────────────────────────────────────────────
// Backtest principal
// ─────────────────────────────────────────────────────────────────
function backtestRule(condition) {
  const trades = loadEnrichedTrades();
  const matching = trades.filter(t => tradeMatchesCondition(t, condition));
  const baseline = computeBaseline(trades);
  const stats = groupStats(matching);

  // Période couverte par les trades matching
  let periodDays = 0;
  if (matching.length >= 2) {
    const first = new Date((matching[0].created_at || '') + 'Z').getTime();
    const last = new Date((matching[matching.length - 1].created_at || '') + 'Z').getTime();
    periodDays = Math.round((last - first) / (1000 * 60 * 60 * 24));
  }

  // Historique global (pour le seuil 90j)
  const historyDays = getHistoryDays();

  return {
    matching_trades: matching.length,
    period_days: periodDays,
    history_days_total: historyDays,
    baseline_win_rate_pct: baseline,
    rule_stats: stats,
    delta_vs_baseline: stats ? parseFloat((stats.win_rate_pct - (baseline || 0)).toFixed(1)) : null
  };
}

// ─────────────────────────────────────────────────────────────────
// Verdict de validation : passe ou échoue les seuils stricts
// ─────────────────────────────────────────────────────────────────
function evaluateBacktestVerdict(backtestResult) {
  const reasons = [];
  let canValidate = true;

  // Seuil 1 : historique global ≥ 90 jours
  if (backtestResult.history_days_total < HISTORIQUE_MINIMUM_JOURS) {
    canValidate = false;
    reasons.push(`historique total ${backtestResult.history_days_total}j < ${HISTORIQUE_MINIMUM_JOURS}j requis`);
  }

  // Seuil 2 : n_trades matching ≥ 20
  if (backtestResult.matching_trades < N_TRADES_MIN_VALIDATION) {
    canValidate = false;
    reasons.push(`${backtestResult.matching_trades} trades matching < ${N_TRADES_MIN_VALIDATION} requis`);
  }

  // Seuil 3 : win rate avec règle ≥ baseline + 5
  if (!backtestResult.rule_stats) {
    canValidate = false;
    reasons.push('aucun trade matching, stats nulles');
  } else {
    if (backtestResult.delta_vs_baseline < WR_DELTA_MIN_VALIDATION) {
      canValidate = false;
      reasons.push(`delta WR ${backtestResult.delta_vs_baseline}% < +${WR_DELTA_MIN_VALIDATION}% requis`);
    }
    // Seuil 4 : expectancy positive
    if (backtestResult.rule_stats.expectancy <= 0) {
      canValidate = false;
      reasons.push(`expectancy ${backtestResult.rule_stats.expectancy} <= 0`);
    }
  }

  return {
    can_validate: canValidate,
    reasons,
    standby_mode: backtestResult.history_days_total < HISTORIQUE_MINIMUM_JOURS
  };
}

module.exports = {
  HISTORIQUE_MINIMUM_JOURS,
  N_TRADES_MIN_VALIDATION,
  WR_DELTA_MIN_VALIDATION,
  getHistoryDays,
  tradeMatchesCondition,
  backtestRule,
  evaluateBacktestVerdict
};
