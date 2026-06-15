// ─────────────────────────────────────────────────────────────────────────────
// CALIBRATION BY BUCKET — ORACLE V3
//
// Mesure si la confidence predite par Sonnet correspond au winrate reel.
// Groupe les trades fermes par bucket de confidence (50-55, 55-60, 60-65, etc.)
// et calcule pour chaque bucket :
//   - n : nombre de trades
//   - predicted_wr : winrate predit (= moyenne de confidence)
//   - actual_wr : winrate reel (wins / n)
//   - calibration_error : abs(predicted - actual) en points
//   - avg_pnl_usd : P&L moyen en $
//   - brier : score de Brier (erreur quadratique moyenne de calibration)
//
// Utilisation :
//   - Injecte un bloc compact dans le prompt Sonnet (apres n_total >= 10)
//     pour qu'il voie sa propre calibration historique et ajuste sa confidence
//   - Expose via CLI pour audit manuel
//
// IMPORTANT : Read-only sur la table trades, aucun write. Aucun risque pour
// les trades en cours.
// ─────────────────────────────────────────────────────────────────────────────

const { getDb } = require('./memory');

const BUCKET_WIDTH = 5; // 50-55, 55-60, 60-65, ...
const MIN_N_PER_BUCKET = 3; // en dessous, bucket trop bruite pour etre affiche
const MIN_N_TOTAL = 10; // en dessous, on ne fait rien

/**
 * Calcule la calibration par bucket de confidence sur les trades fermes.
 * @param {object} opts
 * @param {number} [opts.minNTotal=MIN_N_TOTAL] seuil global minimum
 * @param {number} [opts.minNPerBucket=MIN_N_PER_BUCKET] seuil par bucket
 * @param {boolean} [opts.excludeBugs=true] exclut les trades marques is_bug
 * @param {string|null} [opts.since=null] ISO date — ne compte que les trades apres (pour isoler l'ere V3)
 * @returns {object|null} { n_total, overall_wr, overall_conf, overall_error, brier, buckets: [...] } ou null si insuffisant
 */
function computeCalibrationBuckets(opts = {}) {
  const {
    minNTotal = MIN_N_TOTAL,
    minNPerBucket = MIN_N_PER_BUCKET,
    excludeBugs = true,
    since = null,
  } = opts;

  const db = getDb();

  const whereClauses = ["status = 'closed'", 'confidence > 0'];
  if (excludeBugs) whereClauses.push('(is_bug = 0 OR is_bug IS NULL)');
  if (since) whereClauses.push(`created_at >= '${since}'`);
  const whereSql = whereClauses.join(' AND ');

  const total = db.prepare(`
    SELECT COUNT(*) as n,
           SUM(CASE WHEN pnl_usd > 0 THEN 1 ELSE 0 END) as wins,
           AVG(confidence) as avg_conf,
           AVG(pnl_usd) as avg_pnl,
           SUM(pnl_usd) as total_pnl
    FROM trades
    WHERE ${whereSql}
  `).get();

  if (!total || total.n < minNTotal) {
    return {
      n_total: total?.n || 0,
      below_threshold: true,
      min_n_total: minNTotal,
      buckets: [],
    };
  }

  const overallWr = total.wins / total.n;
  const overallConf = (total.avg_conf || 0) / 100;
  const overallError = Math.abs(overallConf - overallWr);

  // Buckets groupes par tranche de BUCKET_WIDTH
  const rows = db.prepare(`
    SELECT CAST(confidence / ${BUCKET_WIDTH} AS INT) * ${BUCKET_WIDTH} as bucket_min,
           COUNT(*) as n,
           SUM(CASE WHEN pnl_usd > 0 THEN 1 ELSE 0 END) as wins,
           AVG(confidence) as avg_conf,
           AVG(pnl_usd) as avg_pnl,
           SUM(pnl_usd) as sum_pnl
    FROM trades
    WHERE ${whereSql}
    GROUP BY bucket_min
    ORDER BY bucket_min
  `).all();

  // Brier score global : moyenne des (confidence - outcome)^2 sur chaque trade
  const brierRow = db.prepare(`
    SELECT AVG(POWER((confidence / 100.0) - (CASE WHEN pnl_usd > 0 THEN 1.0 ELSE 0.0 END), 2)) as brier
    FROM trades
    WHERE ${whereSql}
  `).get();
  const brier = brierRow?.brier || null;

  const buckets = rows
    .filter(r => r.n >= minNPerBucket)
    .map(r => {
      const predictedWr = (r.avg_conf || 0) / 100;
      const actualWr = r.wins / r.n;
      return {
        bucket_min: r.bucket_min,
        bucket_max: r.bucket_min + BUCKET_WIDTH,
        n: r.n,
        wins: r.wins,
        predicted_wr: +predictedWr.toFixed(3),
        actual_wr: +actualWr.toFixed(3),
        calibration_error: +(actualWr - predictedWr).toFixed(3),
        avg_pnl_usd: +(r.avg_pnl || 0).toFixed(3),
        sum_pnl_usd: +(r.sum_pnl || 0).toFixed(3),
      };
    });

  return {
    n_total: total.n,
    overall_wr: +overallWr.toFixed(3),
    overall_conf: +overallConf.toFixed(3),
    overall_error: +(overallWr - overallConf).toFixed(3),
    overall_pnl_usd: +(total.total_pnl || 0).toFixed(2),
    brier: brier !== null ? +brier.toFixed(4) : null,
    buckets,
    below_threshold: false,
    min_n_total: minNTotal,
  };
}

/**
 * Formate la calibration pour injection dans le prompt Sonnet.
 * Retourne une string compacte ou null si pas assez de donnees.
 */
function formatCalibrationForPrompt(opts = {}) {
  const cal = computeCalibrationBuckets(opts);
  if (!cal || cal.below_threshold) {
    return `CALIBRATION : insuffisante (${cal?.n_total || 0} trades fermes, seuil ${cal?.min_n_total || MIN_N_TOTAL}). Aucun ajustement applique.`;
  }

  const lines = [];
  const sign = cal.overall_error >= 0 ? '+' : '';
  lines.push(`CALIBRATION (${cal.n_total} trades fermes | Brier ${cal.brier ?? 'n/a'} | P&L cumule $${cal.overall_pnl_usd})`);
  lines.push(`Global : confidence moyenne ${(cal.overall_conf * 100).toFixed(1)}% vs winrate reel ${(cal.overall_wr * 100).toFixed(1)}% (ecart ${sign}${(cal.overall_error * 100).toFixed(1)}pts)`);

  if (cal.buckets.length > 0) {
    lines.push('Par bucket de confidence :');
    for (const b of cal.buckets) {
      const errSign = b.calibration_error >= 0 ? '+' : '';
      const wrPct = (b.actual_wr * 100).toFixed(0);
      const predPct = (b.predicted_wr * 100).toFixed(0);
      const errPct = (b.calibration_error * 100).toFixed(0);
      lines.push(`  ${b.bucket_min}-${b.bucket_max}% : n=${b.n} | reel ${wrPct}% (ecart ${errSign}${errPct}pts) | P&L moyen $${b.avg_pnl_usd}`);
    }
  } else {
    lines.push('(aucun bucket avec n >= ' + MIN_N_PER_BUCKET + ')');
  }

  // Interpretation + nudge pour Sonnet
  if (Math.abs(cal.overall_error) >= 0.08) {
    if (cal.overall_error > 0) {
      lines.push('Interpretation : Sonnet est SOUS-confiant (winrate reel > confidence predite). Tu peux augmenter legerement ta confidence sur les setups similaires.');
    } else {
      lines.push('Interpretation : Sonnet est SUR-confiant (winrate reel < confidence predite). Reduit legerement ta confidence pour mieux calibrer.');
    }
  } else if (cal.n_total >= MIN_N_TOTAL) {
    lines.push('Interpretation : calibration acceptable (ecart < 8pts). Conserve ta methode actuelle.');
  }

  return lines.join('\n');
}

/**
 * Genere un resume JSON compact pour les dashboards / CLI.
 */
function getCalibrationSummary(opts = {}) {
  return computeCalibrationBuckets(opts);
}

module.exports = {
  computeCalibrationBuckets,
  formatCalibrationForPrompt,
  getCalibrationSummary,
  BUCKET_WIDTH,
  MIN_N_PER_BUCKET,
  MIN_N_TOTAL,
};
