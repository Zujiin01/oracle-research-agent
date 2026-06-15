// src/brain/learnedRules.js — Phase 4 (API consolidée)
// Orchestre le cycle complet : detect → backtest → store → match.
// L'activation manuelle reste réservée à Didier (status 'validated' → 'active').

'use strict';

const { getDb } = require('./memory');
const { detectCandidates } = require('./patternDetector');
const {
  backtestRule,
  evaluateBacktestVerdict,
  getHistoryDays,
  tradeMatchesCondition,
  HISTORIQUE_MINIMUM_JOURS
} = require('./ruleBacktester');

// ─────────────────────────────────────────────────────────────────
// Run cycle complet : détecte → backtest → upsert dans learned_rules
// ─────────────────────────────────────────────────────────────────
function runDetectionCycle({ dryRun = false } = {}) {
  const db = getDb();
  const detection = detectCandidates();
  const historyDays = getHistoryDays();
  const standby = historyDays < HISTORIQUE_MINIMUM_JOURS;

  const results = {
    started_at: new Date().toISOString(),
    history_days: historyDays,
    standby_mode: standby,
    candidates_detected: detection.candidates.length,
    baseline_win_rate: detection.baseline,
    total_trades: detection.total_trades,
    candidates_processed: [],
    skipped: detection.reason || null
  };

  for (const c of detection.candidates) {
    const backtest = backtestRule(c.condition);
    const verdict = evaluateBacktestVerdict(backtest);

    let status, rejectReason = null;
    if (verdict.can_validate) {
      status = 'validated'; // Didier devra activer manuellement (→ 'active')
    } else if (verdict.standby_mode) {
      status = 'candidate'; // En attente de plus d'historique
      rejectReason = verdict.reasons.join(' | ');
    } else {
      status = 'rejected';
      rejectReason = verdict.reasons.join(' | ');
    }

    if (!dryRun) {
      // Upsert : si une rule avec la même condition existe déjà en candidate,
      // on update son backtest. Sinon insert.
      const conditionStr = JSON.stringify(c.condition);
      const existing = db.prepare(`
        SELECT id, status FROM learned_rules
        WHERE condition_json = ? AND status IN ('candidate', 'rejected')
      `).get(conditionStr);

      if (existing) {
        db.prepare(`
          UPDATE learned_rules
          SET status = ?, backtest_json = ?, reject_reason = ?,
              validated_at = CASE WHEN ? = 'validated' THEN datetime('now') ELSE NULL END
          WHERE id = ?
        `).run(status, JSON.stringify(backtest), rejectReason, status, existing.id);
      } else {
        db.prepare(`
          INSERT INTO learned_rules (status, source, condition_json, action_json, backtest_json, reject_reason, validated_at)
          VALUES (?, 'pattern_detector', ?, ?, ?, ?,
            CASE WHEN ? = 'validated' THEN datetime('now') ELSE NULL END)
        `).run(status, conditionStr, JSON.stringify(c.action), JSON.stringify(backtest), rejectReason, status);
      }
    }

    results.candidates_processed.push({
      label: c.label,
      condition: c.condition,
      stats: backtest.rule_stats,
      verdict_status: status,
      reasons: verdict.reasons
    });
  }

  return results;
}

// ─────────────────────────────────────────────────────────────────
// Récupère les règles ACTIVES qui matchent un contexte donné
// (utilisé par analyst.js pour injecter un bias dans le user message)
// ─────────────────────────────────────────────────────────────────
function getActiveRulesForContext(currentContext) {
  // currentContext = { direction, confidence, regime, ... } (data du moment)
  const db = getDb();
  const activeRules = db.prepare("SELECT * FROM learned_rules WHERE status = 'active'").all();
  const matched = [];

  for (const r of activeRules) {
    let condition;
    try { condition = JSON.parse(r.condition_json); } catch { continue; }

    // Adapte le contexte au format attendu par tradeMatchesCondition
    const fakeTrade = {
      direction: currentContext.direction,
      confidence: currentContext.confidence,
      close_reason: null,
      metadata: { regime: currentContext.regime }
    };
    if (tradeMatchesCondition(fakeTrade, condition)) {
      let action;
      try { action = JSON.parse(r.action_json); } catch { action = {}; }
      matched.push({
        id: r.id,
        condition,
        action,
        backtest: (() => { try { return JSON.parse(r.backtest_json || '{}'); } catch { return {}; } })()
      });

      // Tracking : incrément hit_count + last_used_at
      db.prepare(`
        UPDATE learned_rules
        SET hit_count = hit_count + 1, last_used_at = datetime('now')
        WHERE id = ?
      `).run(r.id);
    }
  }

  return matched;
}

// ─────────────────────────────────────────────────────────────────
// EARLY_SIGNAL_MODE — Récupère les "weak signals" : candidates qui ont
// n>=5 et |delta WR| >= 10%, mais pas encore validées (standby ou rejected
// pour cause de seuils 90j/n>=20). Indice non contraignant pour Sonnet.
// ─────────────────────────────────────────────────────────────────
const WEAK_SIGNAL_MIN_N = 5;
const WEAK_SIGNAL_MIN_DELTA = 10;

function getWeakSignalsForContext(currentContext) {
  const db = getDb();
  // On scanne les candidates ET les rejected (qui peuvent contenir des patterns
  // intéressants bloqués uniquement par le seuil 90j ou n<20)
  const rows = db.prepare(`
    SELECT * FROM learned_rules
    WHERE status IN ('candidate', 'rejected')
  `).all();

  const matched = [];
  for (const r of rows) {
    let condition, backtest;
    try { condition = JSON.parse(r.condition_json); } catch { continue; }
    try { backtest = JSON.parse(r.backtest_json || '{}'); } catch { backtest = {}; }

    const stats = backtest.rule_stats;
    if (!stats || stats.n < WEAK_SIGNAL_MIN_N) continue;
    const delta = backtest.delta_vs_baseline;
    if (delta == null || Math.abs(delta) < WEAK_SIGNAL_MIN_DELTA) continue;

    // Match contre le contexte courant
    const fakeTrade = {
      direction: currentContext.direction,
      confidence: currentContext.confidence,
      close_reason: null,
      metadata: { regime: currentContext.regime }
    };
    if (!tradeMatchesCondition(fakeTrade, condition)) continue;

    matched.push({
      id: r.id,
      condition,
      n: stats.n,
      win_rate_pct: stats.win_rate_pct,
      delta_vs_baseline: delta,
      expectancy: stats.expectancy,
      bias: delta > 0 ? 'positive' : 'negative'
    });
  }
  return matched;
}

// ─────────────────────────────────────────────────────────────────
// API helpers (CLI / dashboard)
// ─────────────────────────────────────────────────────────────────
function listRulesByStatus(status = null) {
  const db = getDb();
  const sql = status
    ? 'SELECT * FROM learned_rules WHERE status = ? ORDER BY id DESC'
    : 'SELECT * FROM learned_rules ORDER BY id DESC';
  return (status ? db.prepare(sql).all(status) : db.prepare(sql).all()).map(r => ({
    id: r.id,
    status: r.status,
    source: r.source,
    condition: (() => { try { return JSON.parse(r.condition_json); } catch { return {}; } })(),
    action: (() => { try { return JSON.parse(r.action_json); } catch { return {}; } })(),
    backtest: (() => { try { return JSON.parse(r.backtest_json || '{}'); } catch { return {}; } })(),
    reject_reason: r.reject_reason,
    hit_count: r.hit_count,
    last_used_at: r.last_used_at,
    created_at: r.created_at,
    validated_at: r.validated_at,
    activated_at: r.activated_at
  }));
}

// Activation manuelle (Didier doit valider lui-même)
function activateRule(id) {
  const db = getDb();
  const r = db.prepare('SELECT * FROM learned_rules WHERE id = ?').get(id);
  if (!r) return { ok: false, reason: 'rule not found' };
  if (r.status !== 'validated') return { ok: false, reason: `cannot activate from status ${r.status}` };
  db.prepare("UPDATE learned_rules SET status = 'active', activated_at = datetime('now') WHERE id = ?").run(id);
  return { ok: true, id };
}

function deactivateRule(id) {
  const db = getDb();
  db.prepare("UPDATE learned_rules SET status = 'validated', activated_at = NULL WHERE id = ?").run(id);
  return { ok: true, id };
}

module.exports = {
  runDetectionCycle,
  getActiveRulesForContext,
  getWeakSignalsForContext,
  listRulesByStatus,
  activateRule,
  deactivateRule,
  HISTORIQUE_MINIMUM_JOURS,
  WEAK_SIGNAL_MIN_N,
  WEAK_SIGNAL_MIN_DELTA
};
