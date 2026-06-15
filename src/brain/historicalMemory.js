// src/brain/historicalMemory.js — Phase 2 : mémoire historique unifiée
// Une seule table `historical_context` avec 3 blocs SETUP / CONTEXT / OUTCOME.
// Embeddings locaux via @xenova/transformers (multilingual-e5-small, $0).
// Cosine similarity en pur JS (linear scan, <5ms sur 200 lignes).

'use strict';

const { getDb } = require('./memory');
const { embed, cosineSimilarity, embeddingToBuffer, DIMS } = require('./embeddings');

// ─────────────────────────────────────────────────────────────────
// Sérialisation : transforme un trade/decision/event en 3 blocs texte
// ─────────────────────────────────────────────────────────────────

function buildTradeBlocks(trade, marketCtx = null) {
  // SETUP : ce qui caractérise le trade lui-même
  const reasoning = (trade.reasoning || '')
    .replace(/\[.*?\]\s*/g, '') // strip [PREDATOR] / [SONNET] tags
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  const setup_text = `${trade.direction} x${trade.leverage || 3} | conf ${trade.confidence || 0}% | ${reasoning || 'no reasoning'}`;

  // CONTEXT : état du marché au moment de l'entrée
  // Si marketCtx fourni (analyse correspondante), on enrichit. Sinon minimal.
  const parts = [`BTC entry $${trade.entry_price}`];
  if (marketCtx) {
    if (marketCtx.regime)        parts.push(`regime ${marketCtx.regime}`);
    if (marketCtx.rsi_1h != null) parts.push(`RSI 1h ${Number(marketCtx.rsi_1h).toFixed(0)}`);
    if (marketCtx.rsi_4h != null) parts.push(`RSI 4h ${Number(marketCtx.rsi_4h).toFixed(0)}`);
    if (marketCtx.funding != null) parts.push(`funding ${(Number(marketCtx.funding) * 100).toFixed(4)}%`);
    if (marketCtx.vd_1h != null)   parts.push(`VD 1h ${Number(marketCtx.vd_1h).toFixed(2)} BTC`);
    if (marketCtx.ob_imbalance != null) parts.push(`OB imb ${Number(marketCtx.ob_imbalance).toFixed(2)}`);
    if (marketCtx.atr_ratio != null) parts.push(`ATR ratio ${Number(marketCtx.atr_ratio).toFixed(2)}x`);
  }
  const context_text = parts.join(' | ');

  // OUTCOME : résultat du trade
  let outcome_text = 'no outcome (still open)';
  if (trade.status === 'closed' && trade.pnl_usd != null) {
    const sign = trade.pnl_usd >= 0 ? '+' : '';
    const pnlPct = (trade.pnl_pct != null) ? ` (${sign}${trade.pnl_pct.toFixed(2)}%)` : '';
    let durationStr = '';
    if (trade.created_at && trade.closed_at) {
      const startTs = trade.created_at.endsWith('Z') ? trade.created_at : trade.created_at + 'Z';
      const endTs = trade.closed_at.endsWith('Z') ? trade.closed_at : trade.closed_at + 'Z';
      const minutes = Math.round((new Date(endTs).getTime() - new Date(startTs).getTime()) / 60000);
      if (minutes >= 0) {
        if (minutes < 60) durationStr = ` en ${minutes}m`;
        else durationStr = ` en ${Math.floor(minutes / 60)}h${(minutes % 60).toString().padStart(2, '0')}m`;
      }
    }
    outcome_text = `${trade.close_reason || 'closed'} ${sign}$${trade.pnl_usd.toFixed(2)}${pnlPct}${durationStr}`;
  }

  return { setup_text, context_text, outcome_text };
}

function buildPredatorDecisionBlocks(decision, marketCtx = null) {
  const triggers = (() => {
    try { return JSON.parse(decision.triggers_evaluated || '[]'); } catch { return []; }
  })();
  const triggerNames = triggers.filter(t => t.points > 0).map(t => t.name).join(',') || 'none';
  const setup_text = `PREDATOR ${decision.state} | quality ${decision.quality || '?'} | bias ${decision.direction_bias || 'NONE'} | triggers: ${triggerNames}`;

  const parts = [`score ${decision.score}`, `LONG=${decision.long_points}pts`, `SHORT=${decision.short_points}pts`];
  if (marketCtx) {
    if (marketCtx.regime) parts.push(`regime ${marketCtx.regime}`);
    if (marketCtx.price)  parts.push(`BTC $${marketCtx.price}`);
  }
  const context_text = parts.join(' | ');

  const outcome_text = decision.sonnet_called
    ? (decision.trade_id ? `trade #${decision.trade_id} executed` : 'sonnet called, no trade')
    : 'no sonnet call';

  return { setup_text, context_text, outcome_text };
}

function buildMacroEventBlocks(event) {
  // event = { event_type, surprise, btc_price_at, t5_pct, t15_pct, t30_pct, t60_pct, notes }
  const setup_text = `MACRO_EVENT ${event.event_type} surprise ${event.surprise || 'neutral'}`;
  const context_text = `BTC pre-event $${event.btc_price_at} | ${event.notes || ''}`.trim();
  const reactions = [];
  if (event.t5_pct != null)  reactions.push(`T+5min ${event.t5_pct >= 0 ? '+' : ''}${event.t5_pct}%`);
  if (event.t15_pct != null) reactions.push(`T+15min ${event.t15_pct >= 0 ? '+' : ''}${event.t15_pct}%`);
  if (event.t30_pct != null) reactions.push(`T+30min ${event.t30_pct >= 0 ? '+' : ''}${event.t30_pct}%`);
  if (event.t60_pct != null) reactions.push(`T+60min ${event.t60_pct >= 0 ? '+' : ''}${event.t60_pct}%`);
  const outcome_text = reactions.join(' | ') || 'no reaction recorded';
  return { setup_text, context_text, outcome_text };
}

// ─────────────────────────────────────────────────────────────────
// Insertion / record
// ─────────────────────────────────────────────────────────────────

async function insertContext({ type, ref_id, event_at, blocks, metadata }) {
  const db = getDb();
  const fullText = `${blocks.setup_text} | ${blocks.context_text} | ${blocks.outcome_text}`;
  const emb = await embed(fullText, 'passage');
  const buf = embeddingToBuffer(emb);

  // Upsert : si (type, ref_id) existe déjà, on remplace (utile pour backfill rejoué)
  if (type && ref_id != null) {
    db.prepare('DELETE FROM historical_context WHERE type = ? AND ref_id = ?').run(type, ref_id);
  }
  const stmt = db.prepare(`
    INSERT INTO historical_context (event_at, type, ref_id, setup_text, context_text, outcome_text, embedding, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return stmt.run(
    event_at || null,
    type,
    ref_id || null,
    blocks.setup_text,
    blocks.context_text,
    blocks.outcome_text,
    buf,
    JSON.stringify(metadata || {})
  );
}

// Hook appelé par agent.js quand un trade est clôturé.
// `marketCtx` peut être extrait de la dernière analyse via getMarketCtxForTrade().
async function recordTradeOutcome(trade, marketCtx = null) {
  if (!trade || trade.is_bug) return null;
  const blocks = buildTradeBlocks(trade, marketCtx);
  const metadata = {
    direction: trade.direction,
    leverage: trade.leverage,
    confidence: trade.confidence,
    pnl_usd: trade.pnl_usd,
    pnl_pct: trade.pnl_pct,
    close_reason: trade.close_reason,
    is_winner: trade.pnl_usd > 0 ? 1 : 0,
    entry_price: trade.entry_price
  };
  return insertContext({
    type: 'trade',
    ref_id: trade.id,
    event_at: trade.closed_at || trade.created_at,
    blocks,
    metadata
  });
}

async function recordPredatorDecisionContext(decision, marketCtx = null) {
  if (!decision || !decision.id) return null;
  const blocks = buildPredatorDecisionBlocks(decision, marketCtx);
  const metadata = {
    state: decision.state,
    quality: decision.quality,
    score: decision.score,
    direction_bias: decision.direction_bias
  };
  return insertContext({
    type: 'predator_decision',
    ref_id: decision.id,
    event_at: decision.created_at,
    blocks,
    metadata
  });
}

async function recordMacroEvent(event) {
  const blocks = buildMacroEventBlocks(event);
  const metadata = {
    event_type: event.event_type,
    surprise: event.surprise,
    btc_price_at: event.btc_price_at,
    t5_pct: event.t5_pct,
    t15_pct: event.t15_pct,
    t30_pct: event.t30_pct,
    t60_pct: event.t60_pct
  };
  return insertContext({
    type: 'macro_event',
    ref_id: null,
    event_at: event.event_date,
    blocks,
    metadata
  });
}

// ─────────────────────────────────────────────────────────────────
// Recherche par similarité (cosine) — wildcard trade activé
// ─────────────────────────────────────────────────────────────────

// Lit toutes les lignes d'un type donné et leur embedding.
function loadCandidates(typeFilter = null) {
  const db = getDb();
  const sql = typeFilter
    ? 'SELECT id, type, ref_id, setup_text, context_text, outcome_text, embedding, metadata_json, event_at FROM historical_context WHERE type = ? AND embedding IS NOT NULL'
    : 'SELECT id, type, ref_id, setup_text, context_text, outcome_text, embedding, metadata_json, event_at FROM historical_context WHERE embedding IS NOT NULL';
  const rows = typeFilter ? db.prepare(sql).all(typeFilter) : db.prepare(sql).all();
  return rows.map(r => ({
    id: r.id,
    type: r.type,
    ref_id: r.ref_id,
    setup_text: r.setup_text,
    context_text: r.context_text,
    outcome_text: r.outcome_text,
    event_at: r.event_at,
    metadata: (() => { try { return JSON.parse(r.metadata_json || '{}'); } catch { return {}; } })(),
    embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, DIMS)
  }));
}

// Cherche les contextes les plus similaires.
// Wildcard trade : on garantit qu'au moins 1 trade apparaît dans les résultats,
// même s'il n'est pas dans le top-k cosine global. Anti-echo chamber.
async function findSimilarContext(queryText, { topK = 3, includeWildcardTrade = true } = {}) {
  const queryEmb = await embed(queryText, 'query');
  const all = loadCandidates();
  if (all.length === 0) return [];

  const scored = all.map(c => ({ ...c, similarity: cosineSimilarity(queryEmb, c.embedding) }));
  scored.sort((a, b) => b.similarity - a.similarity);

  const top = scored.slice(0, topK);

  // Wildcard trade : si aucun 'trade' dans le top, on injecte le top trade.
  if (includeWildcardTrade && !top.some(c => c.type === 'trade')) {
    const topTrade = scored.find(c => c.type === 'trade');
    if (topTrade) {
      top.push({ ...topTrade, _wildcard: true });
    }
  }

  // Cleanup : on retire le champ embedding pour ne pas le sérialiser
  return top.map(c => ({
    id: c.id,
    type: c.type,
    ref_id: c.ref_id,
    setup_text: c.setup_text,
    context_text: c.context_text,
    outcome_text: c.outcome_text,
    event_at: c.event_at,
    metadata: c.metadata,
    similarity: parseFloat(c.similarity.toFixed(3)),
    wildcard: c._wildcard || false
  }));
}

// ─────────────────────────────────────────────────────────────────
// Régime de marché 14j (agrégé, pas d'embedding)
// Inclut market_activity = nombre de cycles non-TRASH sur 14j
// ─────────────────────────────────────────────────────────────────

function getMarketRegime14d() {
  const db = getDb();

  // Stats sur les analyses des 14 derniers jours
  const analyses = db.prepare(`
    SELECT decision FROM analyses
    WHERE created_at >= datetime('now', '-14 days')
    ORDER BY id DESC
  `).all();

  // Stats sur les decisions Predator des 14 derniers jours
  const predatorDecs = db.prepare(`
    SELECT state, quality, score, direction_bias FROM predator_decisions
    WHERE created_at >= datetime('now', '-14 days')
  `).all();

  // Stats sur les trades clôturés des 14 derniers jours
  // (COALESCE car closed_at n'est pas peuplé pour les vieux trades — fallback created_at)
  const trades = db.prepare(`
    SELECT pnl_usd, direction, close_reason FROM trades
    WHERE status = 'closed' AND (is_bug IS NULL OR is_bug = 0)
      AND COALESCE(closed_at, created_at) >= datetime('now', '-14 days')
  `).all();

  // Direction bias depuis Sonnet
  const dirCounts = { LONG: 0, SHORT: 0, SKIP: 0 };
  for (const a of analyses) {
    try {
      const dec = JSON.parse(a.decision || '{}');
      const d = (dec.direction || dec.action || 'SKIP').toUpperCase();
      if (d in dirCounts) dirCounts[d]++;
    } catch {}
  }
  const total = Math.max(1, dirCounts.LONG + dirCounts.SHORT + dirCounts.SKIP);
  const longRatio = (dirCounts.LONG / total * 100).toFixed(0);
  const shortRatio = (dirCounts.SHORT / total * 100).toFixed(0);
  const skipRatio = (dirCounts.SKIP / total * 100).toFixed(0);

  // Distribution qualité Predator
  const qualityCounts = { HIGH: 0, MEDIUM: 0, LOW: 0, TRASH: 0 };
  for (const d of predatorDecs) {
    if (d.quality && d.quality in qualityCounts) qualityCounts[d.quality]++;
  }

  // market_activity : nombre de cycles avec edge réel (non-TRASH) / total
  // Reflète si le marché a offert des opportunités ou s'il était plat.
  const totalDecs = predatorDecs.length;
  const nonTrash = totalDecs - qualityCounts.TRASH;
  const activityRatio = totalDecs > 0 ? (nonTrash / totalDecs) : 0;
  let marketActivity;
  if (totalDecs < 5)              marketActivity = 'INSUFFICIENT_DATA';
  else if (activityRatio >= 0.50) marketActivity = 'HIGH';
  else if (activityRatio >= 0.25) marketActivity = 'MEDIUM';
  else if (activityRatio >= 0.10) marketActivity = 'LOW';
  else                            marketActivity = 'FLAT';

  // Stats P&L
  const wins = trades.filter(t => t.pnl_usd > 0);
  const winRate = trades.length > 0 ? (wins.length / trades.length * 100).toFixed(0) : null;
  const totalPnl = trades.reduce((s, t) => s + (t.pnl_usd || 0), 0);

  // Trend dominant
  let trend;
  if (longRatio > 60)      trend = 'BULLISH';
  else if (shortRatio > 60) trend = 'BEARISH';
  else if (skipRatio > 70)  trend = 'NO_EDGE';
  else                      trend = 'MIXED';

  return {
    period: '14d',
    trend,
    market_activity: marketActivity,
    activity_ratio: parseFloat(activityRatio.toFixed(2)),
    cycles_analyzed: totalDecs,
    direction_distribution: { LONG: `${longRatio}%`, SHORT: `${shortRatio}%`, SKIP: `${skipRatio}%` },
    predator_quality_distribution: qualityCounts,
    trades_closed: trades.length,
    win_rate_pct: winRate,
    net_pnl_usd: parseFloat(totalPnl.toFixed(2))
  };
}

// ─────────────────────────────────────────────────────────────────
// Recherche d'event macro pertinent
// ─────────────────────────────────────────────────────────────────

// Récupère un event macro similaire au type courant (ex: prochain CPI → cherche réactions passées CPI).
function getRelevantMacroEvent(eventType, { onlyPast = true } = {}) {
  const db = getDb();
  const sql = onlyPast
    ? 'SELECT * FROM historical_context WHERE type = ? AND json_extract(metadata_json, \'$.event_type\') = ? ORDER BY event_at DESC LIMIT 1'
    : 'SELECT * FROM historical_context WHERE type = ? AND json_extract(metadata_json, \'$.event_type\') = ? ORDER BY event_at DESC LIMIT 1';
  const row = db.prepare(sql).get('macro_event', eventType);
  if (!row) return null;
  return {
    setup_text: row.setup_text,
    context_text: row.context_text,
    outcome_text: row.outcome_text,
    metadata: (() => { try { return JSON.parse(row.metadata_json || '{}'); } catch { return {}; } })(),
    event_at: row.event_at
  };
}

// ─────────────────────────────────────────────────────────────────
// Helper : extrait un marketCtx compact depuis une analyse pour
// enrichir le serialiseur de trade au moment du backfill.
// ─────────────────────────────────────────────────────────────────

function getMarketCtxFromAnalysisRow(analysisRow) {
  if (!analysisRow) return null;
  let raw, dec;
  try { raw = JSON.parse(analysisRow.raw_data || '{}'); } catch { return null; }
  try { dec = JSON.parse(analysisRow.decision || '{}'); } catch { dec = {}; }
  return {
    price: raw?.price?.price ?? null,
    rsi_1h: raw?.price?.timeframes?.['1h']?.rsi ?? null,
    rsi_4h: raw?.price?.timeframes?.['4h']?.rsi ?? null,
    funding: raw?.openInterest?.fundingRate ?? null,
    vd_1h: raw?.volumeDelta?.lastHourDelta ?? null,
    ob_imbalance: raw?.orderbook?.bidAskImbalance ?? null,
    atr_ratio: dec?.signals?.atr_ratio ?? null,
    regime: dec?.market_regime ?? dec?.signals?.market_regime ?? null
  };
}

// Trouve l'analyse la plus proche dans le temps d'un trade donné.
function findNearestAnalysisForTrade(trade, maxMinutesGap = 120) {
  const db = getDb();
  const ts = trade.created_at;
  if (!ts) return null;
  // Cherche l'analyse antérieure la plus proche, fallback à la plus proche tout court
  const before = db.prepare(`
    SELECT * FROM analyses
    WHERE created_at <= ?
    ORDER BY created_at DESC LIMIT 1
  `).get(ts);
  const after = db.prepare(`
    SELECT * FROM analyses
    WHERE created_at > ?
    ORDER BY created_at ASC LIMIT 1
  `).get(ts);

  const tsMs = new Date(ts.endsWith('Z') ? ts : ts + 'Z').getTime();
  const candidates = [before, after].filter(Boolean).map(a => {
    const ats = a.created_at.endsWith('Z') ? a.created_at : a.created_at + 'Z';
    return { row: a, gapMs: Math.abs(new Date(ats).getTime() - tsMs) };
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.gapMs - b.gapMs);
  const best = candidates[0];
  if (best.gapMs > maxMinutesGap * 60 * 1000) return best.row; // best-effort, on prend quand même
  return best.row;
}

module.exports = {
  // Builders (pour tests / backfill)
  buildTradeBlocks,
  buildPredatorDecisionBlocks,
  buildMacroEventBlocks,
  // Insert / record
  insertContext,
  recordTradeOutcome,
  recordPredatorDecisionContext,
  recordMacroEvent,
  // Search
  findSimilarContext,
  // Regime + macro
  getMarketRegime14d,
  getRelevantMacroEvent,
  // Helpers
  getMarketCtxFromAnalysisRow,
  findNearestAnalysisForTrade
};
