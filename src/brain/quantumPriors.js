// src/brain/quantumPriors.js
// QUANTUM PRIORS — Axes 1 + 3 (psychologie temporelle + microstructure de session).
//
// Idee : la distribution probabiliste sur les futurs n'est jamais uniforme.
// On enrichit cette distribution avec des "priors" calcules empiriquement
// depuis l'historique. Sonnet recoit ces priors comme contexte et les croise
// avec les signaux instantanes pour localiser la branche dominante.
//
// AXE 1 — TEMPORAL : pour chaque heure UTC (0..23), calcule la frequence
//   historique de mouvements UP / DOWN / FLAT entre deux runs consecutifs
//   (delta de prix entre analyse[i] et analyse[i+1]).
//
// AXE 3 — SESSION : pour chaque session (ASIA / LONDON / NEW_YORK / CLOSE),
//   meme calcul + transitions inter-sessions (passage ASIA->LONDON, etc.).
//
// Le seuil FLAT est |delta| < 0.15% (ce qui correspond a la zone de bruit).
//
// Ces priors sont volontairement DIRECTIONNELS et non probabilistes au sens
// strict : ils servent a INCLINER la distribution, pas a la determiner.

'use strict';

const { getDb } = require('./memory');
const { getSessionState, listTransitions } = require('./sessionState');

const FLAT_THRESHOLD_PCT = 0.15;

// ─── Schema bootstrap ────────────────────────────────────────────────────────
// Note : la table temporal_priors est creee/maintenue par scripts/build_temporal_priors.js
// (schema avec dimension weekday + stats moyennes/std/up_rate). On ne la cree pas ici
// pour eviter de creer un schema concurrent.
function ensureSchema() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_priors (
      session TEXT PRIMARY KEY,
      n_samples INTEGER NOT NULL,
      up_count INTEGER NOT NULL,
      down_count INTEGER NOT NULL,
      flat_count INTEGER NOT NULL,
      up_pct REAL NOT NULL,
      down_pct REAL NOT NULL,
      flat_pct REAL NOT NULL,
      avg_move_pct REAL NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_transitions_priors (
      from_session TEXT NOT NULL,
      to_session TEXT NOT NULL,
      n_samples INTEGER NOT NULL,
      up_count INTEGER NOT NULL,
      down_count INTEGER NOT NULL,
      up_pct REAL NOT NULL,
      down_pct REAL NOT NULL,
      avg_move_pct REAL NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (from_session, to_session)
    );
  `);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function classifyMove(deltaPct) {
  if (Math.abs(deltaPct) < FLAT_THRESHOLD_PCT) return 'flat';
  return deltaPct > 0 ? 'up' : 'down';
}

function safePct(num, den) {
  return den === 0 ? 0 : Math.round((num / den) * 1000) / 10; // 1 decimal
}

// ─── Builder : reconstitue les priors depuis la table analyses ──────────────
function rebuildPriors() {
  ensureSchema();
  const db = getDb();

  const rows = db.prepare(`
    SELECT id, created_at, raw_data
    FROM analyses
    ORDER BY created_at ASC
  `).all();

  if (rows.length < 2) {
    return { error: 'not enough analyses', count: rows.length };
  }

  // Parse + extract price/session/hour pour chaque ligne
  const points = [];
  for (const r of rows) {
    try {
      const raw = JSON.parse(r.raw_data || '{}');
      const price = parseFloat(raw.price?.price ?? raw.price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const dt = new Date(r.created_at.endsWith('Z') ? r.created_at : r.created_at + 'Z');
      const hour = dt.getUTCHours();
      const session = raw.market_session?.session || sessionFromUtcHour(hour);
      points.push({ id: r.id, ts: dt.getTime(), price, hour, session });
    } catch (e) { /* skip */ }
  }

  if (points.length < 2) {
    return { error: 'not enough valid points', count: points.length };
  }

  // Pour chaque transition i -> i+1, calcule deltaPct et update les buckets
  const hourBuckets = new Map(); // hour -> { up, down, flat, sumAbs }
  const sessionBuckets = new Map();
  const transitionBuckets = new Map(); // "from->to" -> { up, down, sumAbs }

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const deltaPct = ((b.price - a.price) / a.price) * 100;
    const cls = classifyMove(deltaPct);

    // Hour bucket : on indexe par l'heure du POINT DE DEPART
    const h = a.hour;
    if (!hourBuckets.has(h)) hourBuckets.set(h, { up: 0, down: 0, flat: 0, sumAbs: 0 });
    const hb = hourBuckets.get(h);
    hb[cls]++;
    hb.sumAbs += Math.abs(deltaPct);

    // Session bucket
    const s = a.session;
    if (!sessionBuckets.has(s)) sessionBuckets.set(s, { up: 0, down: 0, flat: 0, sumAbs: 0 });
    const sb = sessionBuckets.get(s);
    sb[cls]++;
    sb.sumAbs += Math.abs(deltaPct);

    // Transition bucket : seulement si la session change
    if (a.session !== b.session) {
      const key = `${a.session}->${b.session}`;
      if (!transitionBuckets.has(key)) transitionBuckets.set(key, { up: 0, down: 0, flat: 0, sumAbs: 0 });
      const tb = transitionBuckets.get(key);
      tb[cls]++;
      tb.sumAbs += Math.abs(deltaPct);
    }
  }

  // Wipe + insert
  const now = new Date().toISOString();
  db.prepare('DELETE FROM temporal_priors').run();
  db.prepare('DELETE FROM session_priors').run();
  db.prepare('DELETE FROM session_transitions_priors').run();

  const insertHour = db.prepare(`
    INSERT INTO temporal_priors
      (hour_utc, n_samples, up_count, down_count, flat_count, up_pct, down_pct, flat_pct, avg_move_pct, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [hour, b] of hourBuckets.entries()) {
    const n = b.up + b.down + b.flat;
    insertHour.run(
      hour, n, b.up, b.down, b.flat,
      safePct(b.up, n), safePct(b.down, n), safePct(b.flat, n),
      n === 0 ? 0 : Math.round((b.sumAbs / n) * 100) / 100,
      now
    );
  }

  const insertSession = db.prepare(`
    INSERT INTO session_priors
      (session, n_samples, up_count, down_count, flat_count, up_pct, down_pct, flat_pct, avg_move_pct, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [session, b] of sessionBuckets.entries()) {
    const n = b.up + b.down + b.flat;
    insertSession.run(
      session, n, b.up, b.down, b.flat,
      safePct(b.up, n), safePct(b.down, n), safePct(b.flat, n),
      n === 0 ? 0 : Math.round((b.sumAbs / n) * 100) / 100,
      now
    );
  }

  const insertTransition = db.prepare(`
    INSERT INTO session_transitions_priors
      (from_session, to_session, n_samples, up_count, down_count, up_pct, down_pct, avg_move_pct, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [key, b] of transitionBuckets.entries()) {
    const [from_s, to_s] = key.split('->');
    const n = b.up + b.down + b.flat;
    insertTransition.run(
      from_s, to_s, n, b.up, b.down,
      safePct(b.up, n), safePct(b.down, n),
      n === 0 ? 0 : Math.round((b.sumAbs / n) * 100) / 100,
      now
    );
  }

  return {
    hours: hourBuckets.size,
    sessions: sessionBuckets.size,
    transitions: transitionBuckets.size,
    total_samples: points.length - 1
  };
}

// ─── Readers ─────────────────────────────────────────────────────────────────
// Lit le prior pour le bucket exact (hour, weekday). Retourne null si bucket vide
// (cas rare avec 168 buckets sur 5000+ candles).
function getTemporalPriorForHourWeekday(hourUtc, weekday) {
  ensureSchema();
  const db = getDb();
  return db.prepare(
    'SELECT * FROM temporal_priors WHERE hour_utc = ? AND weekday = ?'
  ).get(hourUtc, weekday) || null;
}

// Fallback : moyenne sur l'heure tous weekdays confondus.
function getTemporalPriorForHourAggregated(hourUtc) {
  ensureSchema();
  const db = getDb();
  return db.prepare(`
    SELECT
      ? AS hour_utc,
      SUM(n_samples) AS n_samples,
      SUM(mean_move_pct * n_samples) / NULLIF(SUM(n_samples), 0) AS mean_move_pct,
      AVG(std_pct) AS std_pct,
      SUM(up_rate_pct * n_samples) / NULLIF(SUM(n_samples), 0) AS up_rate_pct
    FROM temporal_priors WHERE hour_utc = ?
  `).get(hourUtc, hourUtc) || null;
}

function getSessionPrior(session) {
  ensureSchema();
  const db = getDb();
  return db.prepare('SELECT * FROM session_priors WHERE session = ?').get(session) || null;
}

// Lit le nouveau schema session_transitions_priors :
// (transition_name TEXT PK, window_minutes INT, mean_move_pct REAL,
//  direction_bias_pct REAL, n_samples INT)
function getTransitionPriorByName(transitionName) {
  const db = getDb();
  try {
    return db.prepare(
      'SELECT * FROM session_transitions_priors WHERE transition_name = ?'
    ).get(transitionName) || null;
  } catch (e) {
    return null;
  }
}

function sessionFromUtcHour(hour) {
  if (hour >= 0 && hour < 8) return 'ASIA';
  if (hour >= 8 && hour < 13) return 'LONDON';
  if (hour >= 13 && hour < 21) return 'NEW_YORK';
  return 'CLOSE';
}

// ─── Bias text builder pour le prompt ────────────────────────────────────────
const WEEKDAY_NAMES = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

function buildPriorsContextBlock(marketData) {
  ensureSchema();
  try {
    const now = new Date();
    const hour = now.getUTCHours();
    const weekday = now.getUTCDay();
    const weekdayName = WEEKDAY_NAMES[weekday];

    const hourBucket = getTemporalPriorForHourWeekday(hour, weekday);
    const hourAgg = getTemporalPriorForHourAggregated(hour);

    // AXE 3 — session state (asia/europe/us avec transitions 06/13/21h UTC)
    const sessionState = getSessionState(now);
    const transitionPrior = getTransitionPriorByName(sessionState.next_transition_name);

    const lines = [];
    lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    lines.push('QUANTUM PRIORS — distribution historique (pour incliner P(LONG)/P(SHORT)/P(NEUTRAL))');
    lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    // AXE 1 — temporal prior (hour x weekday)
    if (hourBucket && hourBucket.n_samples > 0) {
      const meanStr = hourBucket.mean_move_pct >= 0 ? `+${hourBucket.mean_move_pct}` : `${hourBucket.mean_move_pct}`;
      lines.push(`PRIOR TEMPOREL : a ${String(hour).padStart(2, '0')}h UTC le ${weekdayName}, BTC bouge en moyenne ${meanStr}% (std ${hourBucket.std_pct}%, up ${hourBucket.up_rate_pct}%, n=${hourBucket.n_samples})`);
    } else if (hourAgg && hourAgg.n_samples > 0) {
      const m = Math.round(hourAgg.mean_move_pct * 1000) / 1000;
      const meanStr = m >= 0 ? `+${m}` : `${m}`;
      const std = Math.round(hourAgg.std_pct * 1000) / 1000;
      const up = Math.round(hourAgg.up_rate_pct * 10) / 10;
      lines.push(`PRIOR TEMPOREL : a ${String(hour).padStart(2, '0')}h UTC (tous weekdays confondus), BTC bouge en moyenne ${meanStr}% (std ${std}%, up ${up}%, n=${hourAgg.n_samples})`);
    } else {
      lines.push(`PRIOR TEMPOREL (${String(hour).padStart(2, '0')}h UTC ${weekdayName}) : pas encore de prior`);
    }

    // AXE 3 — session state + transition bias
    const minOpen = sessionState.minutes_since_open;
    const minNext = sessionState.minutes_to_next_transition;
    lines.push(`SESSION : actuellement ${sessionState.current_session.toUpperCase()} depuis ${minOpen} min, prochaine transition ${sessionState.next_transition_name} dans ${minNext} min`);

    if (transitionPrior && transitionPrior.n_samples > 0) {
      const meanStr = transitionPrior.mean_move_pct >= 0 ? `+${transitionPrior.mean_move_pct}` : `${transitionPrior.mean_move_pct}`;
      const biasStr = transitionPrior.direction_bias_pct >= 0 ? `+${transitionPrior.direction_bias_pct}` : `${transitionPrior.direction_bias_pct}`;
      lines.push(`BIAIS DE TRANSITION ${sessionState.next_transition_name} : sur fenetre +/-30min, mean move ${meanStr}%, direction_bias ${biasStr}% (n=${transitionPrior.n_samples})`);
    }

    lines.push('');
    lines.push('Ces priors viennent de candles BTC Hyperliquid (1h pour le prior temporel hour x weekday, 5min pour les transitions de session). Ils sont DESCRIPTIFS et servent a INCLINER ta distribution P(LONG)/P(SHORT)/P(NEUTRAL), pas a la determiner. Pondere-les dans branch_weights.temporal_prior et branch_weights.session_bias. Les signaux instantanes restent prioritaires en cas de conflit fort.');

    return lines.join('\n');
  } catch (e) {
    return `[QUANTUM_PRIORS] erreur build: ${e.message}`;
  }
}

module.exports = {
  ensureSchema,
  rebuildPriors,
  getTemporalPriorForHourWeekday,
  getTemporalPriorForHourAggregated,
  getSessionPrior,
  getTransitionPriorByName,
  sessionFromUtcHour,
  buildPriorsContextBlock,
  FLAT_THRESHOLD_PCT
};
