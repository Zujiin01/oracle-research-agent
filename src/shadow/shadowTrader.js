// V7.2 Shadow Trader — 3 variants virtuels evalues a chaque run
// CONSERVATIVE: +5% confidence requise, +0.5 R:R
// NORMAL: meme parametres que le vrai bot (V7.2: R:R 2.0, SL min 0.6%, TP1 1.5%, TP2 2.5%)
// AGGRESSIVE: -5% confidence requise, -0.3 R:R
// Les decisions sont stockees + le P&L simule calcule au run suivant.

const { getDb } = require('../brain/memory');

const VARIANTS = {
  CONSERVATIVE: { conf_delta: +5, rr_delta: +0.5, size_mult: 0.7, name: 'CONSERVATIVE' },
  NORMAL:       { conf_delta: 0,  rr_delta: 0,   size_mult: 1.0, name: 'NORMAL' },
  AGGRESSIVE:   { conf_delta: -5, rr_delta: -0.3, size_mult: 1.3, name: 'AGGRESSIVE' }
};

// V7.2 thresholds
const MIN_SL_PCT = 0.6;   // SL minimum 0.6% de l'entree
const MIN_TP1_PCT = 1.5;  // TP1 minimum 1.5%
const MIN_TP2_PCT = 2.5;  // TP2 minimum 2.5%

// Evalue la decision LLM pour chaque variant et retourne les decisions shadow
function evaluateShadowVariants(decision, marketData) {
  const shadows = [];
  const slDist = decision.entry_price && decision.stop_loss
    ? Math.abs(decision.entry_price - decision.stop_loss) : 0;
  const tpDist = decision.entry_price && decision.take_profit_1
    ? Math.abs(decision.take_profit_1 - decision.entry_price) : 0;
  const rr = slDist > 0 ? tpDist / slDist : 0;

  // V7.2: SL/TP distance checks
  const entry = decision.entry_price || 0;
  const slPct = entry > 0 && decision.stop_loss ? (Math.abs(entry - decision.stop_loss) / entry) * 100 : 0;
  const tp1Pct = entry > 0 && decision.take_profit_1 ? (Math.abs(decision.take_profit_1 - entry) / entry) * 100 : 0;
  const slTooTight = slPct > 0 && slPct < MIN_SL_PCT;
  const tp1TooClose = tp1Pct > 0 && tp1Pct < MIN_TP1_PCT;

  for (const [key, v] of Object.entries(VARIANTS)) {
    const minConf = 58 + v.conf_delta; // V7.2: base 58% (was 60%)
    const baseMinRR = 2.0; // V7.2: unified 2.0:1 (was regime-based)
    const minRR = baseMinRR + v.rr_delta;

    let action = 'SKIP';
    if (decision.direction === 'LONG' || decision.direction === 'SHORT') {
      if (decision.confidence >= minConf && rr >= minRR && !slTooTight && !tp1TooClose) {
        action = decision.direction;
      }
    }

    shadows.push({
      variant: v.name,
      action,
      entry_price: decision.entry_price || null,
      stop_loss: decision.stop_loss || null,
      take_profit_1: decision.take_profit_1 || null,
      leverage: decision.leverage || null,
      confidence: decision.confidence || null,
      rr_ratio: parseFloat(rr.toFixed(2)),
      min_conf_required: minConf,
      min_rr_required: minRR
    });
  }
  return shadows;
}

function saveShadowDecisions(analysisId, shadows) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO shadow_decisions (analysis_id, variant, action, entry_price, stop_loss, take_profit_1, leverage, confidence, rr_ratio)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const s of shadows) {
    stmt.run(analysisId || null, s.variant, s.action, s.entry_price, s.stop_loss, s.take_profit_1, s.leverage, s.confidence, s.rr_ratio);
  }
}

// Resout les shadow decisions non resolues en comparant avec le prix actuel
// Simple: si prix a atteint TP -> win, si prix a atteint SL -> loss
function resolveShadowDecisions(currentPrice) {
  const db = getDb();
  const open = db.prepare(`SELECT * FROM shadow_decisions WHERE resolved = 0 AND action IN ('LONG','SHORT')`).all();
  const resolved = [];
  for (const s of open) {
    if (!s.entry_price || !s.stop_loss || !s.take_profit_1) continue;
    const isLong = s.action === 'LONG';
    let closeReason = null, closePrice = null;
    // Simple heuristic: compare currentPrice vs SL/TP
    if (isLong) {
      if (currentPrice >= s.take_profit_1) { closeReason = 'tp'; closePrice = s.take_profit_1; }
      else if (currentPrice <= s.stop_loss) { closeReason = 'sl'; closePrice = s.stop_loss; }
    } else {
      if (currentPrice <= s.take_profit_1) { closeReason = 'tp'; closePrice = s.take_profit_1; }
      else if (currentPrice >= s.stop_loss) { closeReason = 'sl'; closePrice = s.stop_loss; }
    }

    // Timeout: resolve after 48h regardless
    const createdTs = s.created_at?.endsWith('Z') ? s.created_at : s.created_at + 'Z';
    const ageH = (Date.now() - new Date(createdTs).getTime()) / 3600000;
    if (!closeReason && ageH > 48) {
      closeReason = 'timeout';
      closePrice = currentPrice;
    }
    if (!closeReason) continue;

    const pnlPct = isLong
      ? (closePrice - s.entry_price) / s.entry_price * 100
      : (s.entry_price - closePrice) / s.entry_price * 100;
    // Simulated: notional = 100 USD * leverage * size_mult (variant-specific)
    const sizeMult = VARIANTS[s.variant]?.size_mult || 1.0;
    const pnlUsdSim = (pnlPct / 100) * 100 * (s.leverage || 1) * sizeMult;

    db.prepare(`
      UPDATE shadow_decisions
      SET resolved = 1, resolved_at = CURRENT_TIMESTAMP, close_price = ?, pnl_pct = ?, pnl_usd_simulated = ?, close_reason = ?
      WHERE id = ?
    `).run(closePrice, pnlPct, pnlUsdSim, closeReason, s.id);

    resolved.push({ id: s.id, variant: s.variant, action: s.action, closeReason, pnlPct: pnlPct.toFixed(2) });
  }
  return resolved;
}

// Stats pour dashboard
function getShadowStats() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT variant,
      COUNT(*) as total,
      SUM(CASE WHEN action != 'SKIP' THEN 1 ELSE 0 END) as trades,
      SUM(CASE WHEN resolved = 1 AND pnl_pct > 0 THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN resolved = 1 AND pnl_pct < 0 THEN 1 ELSE 0 END) as losses,
      COALESCE(SUM(pnl_usd_simulated), 0) as total_pnl
    FROM shadow_decisions
    GROUP BY variant
  `).all();
  return rows;
}

module.exports = { evaluateShadowVariants, saveShadowDecisions, resolveShadowDecisions, getShadowStats };
