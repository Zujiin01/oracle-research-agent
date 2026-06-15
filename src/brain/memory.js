const Database = require('better-sqlite3');
const path = require('path');

let db;

function getDb() {
  if (!db) {
    db = new Database(path.join(__dirname, '..', '..', 'data', 'trading.db'));
    db.pragma('journal_mode = WAL');
    initSchema();
  }
  return db;
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      direction TEXT,
      leverage INTEGER,
      entry_price REAL,
      stop_loss REAL,
      take_profit_1 REAL,
      take_profit_2 REAL,
      position_size_usd REAL,
      confidence INTEGER,
      reasoning TEXT,
      status TEXT DEFAULT 'open',
      close_price REAL,
      pnl_usd REAL,
      pnl_pct REAL
    );

    CREATE TABLE IF NOT EXISTS analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      raw_data JSON,
      decision JSON,
      executed BOOLEAN DEFAULT FALSE,
      model TEXT,
      tokens_in INTEGER DEFAULT 0,
      tokens_out INTEGER DEFAULT 0,
      llm_cost_usd REAL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      analysis_id INTEGER,
      direction TEXT,
      target_price REAL,
      time_window_hours REAL,
      confidence INTEGER,
      price_at_prediction REAL,
      market_regime TEXT,
      resolved INTEGER DEFAULT 0,
      resolved_at DATETIME,
      price_at_resolution REAL,
      direction_correct INTEGER,
      target_hit INTEGER,
      timing_correct INTEGER,
      accuracy_score INTEGER
    );

    CREATE TABLE IF NOT EXISTS post_trade_critiques (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      trade_id INTEGER,
      what_was_correct TEXT,
      what_was_missed TEXT,
      source_overweighted TEXT,
      source_underweighted TEXT,
      lesson TEXT
    );

    CREATE TABLE IF NOT EXISTS source_attributions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trade_id INTEGER,
      source_name TEXT,
      was_prioritized INTEGER,
      trade_outcome TEXT
    );

    CREATE TABLE IF NOT EXISTS shadow_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      analysis_id INTEGER,
      variant TEXT,
      action TEXT,
      entry_price REAL,
      stop_loss REAL,
      take_profit_1 REAL,
      leverage INTEGER,
      confidence INTEGER,
      rr_ratio REAL,
      resolved INTEGER DEFAULT 0,
      resolved_at DATETIME,
      close_price REAL,
      pnl_pct REAL,
      pnl_usd_simulated REAL,
      close_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS chatbot_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic TEXT,
      title TEXT,
      content TEXT,
      token_count INTEGER,
      embedding BLOB
    );

    CREATE TABLE IF NOT EXISTS chatbot_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      session_id TEXT,
      user_msg TEXT,
      bot_msg TEXT,
      chunks_used TEXT,
      tokens_in INTEGER,
      tokens_out INTEGER,
      ip TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS oracle_wallets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      balance_gc INTEGER DEFAULT 0,
      total_spent_gc INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS oracle_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      email TEXT NOT NULL,
      type TEXT NOT NULL,
      amount_gc INTEGER NOT NULL,
      description TEXT,
      reference_id TEXT
    );

    CREATE TABLE IF NOT EXISTS community_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      email TEXT NOT NULL,
      direction TEXT NOT NULL,
      price_at_vote REAL,
      resolved INTEGER DEFAULT 0,
      resolved_at DATETIME,
      price_at_resolve REAL,
      correct INTEGER
    );

    CREATE TABLE IF NOT EXISTS paper_portfolio (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      balance_usd REAL DEFAULT 1000,
      total_pnl REAL DEFAULT 0,
      total_trades INTEGER DEFAULT 0,
      wins INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      direction TEXT NOT NULL,
      entry_price REAL NOT NULL,
      size_usd REAL NOT NULL,
      leverage INTEGER DEFAULT 1,
      stop_loss REAL,
      take_profit REAL,
      status TEXT DEFAULT 'open',
      close_price REAL,
      pnl_usd REAL,
      pnl_pct REAL,
      close_reason TEXT,
      closed_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      email TEXT NOT NULL,
      stripe_session_id TEXT UNIQUE,
      amount_usd REAL DEFAULT 30,
      starts_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME NOT NULL,
      status TEXT DEFAULT 'active'
    );
  `);

  // V7.2: LLM cost tracking for all non-analysis calls (critique, consolidation, daily_bias)
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_costs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      call_type TEXT NOT NULL,
      model TEXT,
      tokens_in INTEGER DEFAULT 0,
      tokens_out INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0,
      trade_id INTEGER
    );
  `);

  // Add fees and close_reason columns if missing (migration)
  try { db.exec('ALTER TABLE trades ADD COLUMN fees REAL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE trades ADD COLUMN close_reason TEXT'); } catch {}
  try { db.exec('ALTER TABLE trades ADD COLUMN sources_prioritized TEXT'); } catch {}

  // V7.1: Track forced directional trades
  try { db.exec('ALTER TABLE analyses ADD COLUMN forced_direction INTEGER DEFAULT 0'); } catch {}

  // V11: Track trade closure timestamp for duration analysis
  try { db.exec('ALTER TABLE trades ADD COLUMN closed_at DATETIME'); } catch {}

  // OBSERVER MODE (2026-04-11): link trades to the prediction that inspired them
  // and flag manually-executed trades (Didier via Rabby) so learning loops can
  // differentiate bot-generated fills from manual executions.
  try { db.exec('ALTER TABLE trades ADD COLUMN prediction_id INTEGER'); } catch {}
  try { db.exec('ALTER TABLE trades ADD COLUMN manual_entry INTEGER DEFAULT 0'); } catch {}

  // Predator Engine V3: rule-based gatekeeper decisions
  db.exec(`
    CREATE TABLE IF NOT EXISTS predator_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      state TEXT NOT NULL,
      score INTEGER DEFAULT 0,
      has_high INTEGER DEFAULT 0,
      direction_bias TEXT,
      long_points INTEGER DEFAULT 0,
      short_points INTEGER DEFAULT 0,
      triggers_evaluated TEXT,
      disqualifiers_active TEXT,
      sonnet_called INTEGER DEFAULT 0,
      analysis_id INTEGER,
      trade_id INTEGER,
      reason_text TEXT
    );
  `);
  // Phase 1 ajustement bis: opportunity quality (HIGH/MEDIUM/LOW/TRASH)
  try { db.exec('ALTER TABLE predator_decisions ADD COLUMN quality TEXT'); } catch {}

  // Phase 4 — Self-learning rules (avec validation backtest 90j obligatoire)
  // status : candidate → validated → active (manuel) | rejected | expired
  db.exec(`
    CREATE TABLE IF NOT EXISTS learned_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      validated_at DATETIME,
      activated_at DATETIME,
      status TEXT NOT NULL DEFAULT 'candidate',
      source TEXT NOT NULL,
      condition_json TEXT NOT NULL,
      action_json TEXT NOT NULL,
      backtest_json TEXT,
      hit_count INTEGER DEFAULT 0,
      last_used_at DATETIME,
      reject_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_lr_status ON learned_rules(status);
  `);

  // Phase 2 — Historical context (mémoire historique unifiée)
  // Une seule table avec 3 blocs SETUP/CONTEXT/OUTCOME + embedding 384 dims.
  // Types : 'trade' (wildcard, toujours inclus dans les recherches), 'predator_decision', 'macro_event'.
  db.exec(`
    CREATE TABLE IF NOT EXISTS historical_context (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      event_at DATETIME,
      type TEXT NOT NULL,
      ref_id INTEGER,
      setup_text TEXT,
      context_text TEXT,
      outcome_text TEXT,
      embedding BLOB,
      metadata_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_hc_type ON historical_context(type);
    CREATE INDEX IF NOT EXISTS idx_hc_event_at ON historical_context(event_at);
    CREATE INDEX IF NOT EXISTS idx_hc_ref ON historical_context(type, ref_id);
  `);
}

// Predator Engine V3: persist gatekeeper decision (for audit + post-mortem analysis)
function savePredatorDecision(predatorResult, { sonnetCalled = false, analysisId = null, tradeId = null } = {}) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO predator_decisions (
      state, score, has_high, quality, direction_bias, long_points, short_points,
      triggers_evaluated, disqualifiers_active, sonnet_called,
      analysis_id, trade_id, reason_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return stmt.run(
    predatorResult.state,
    predatorResult.score || 0,
    predatorResult.hasHigh ? 1 : 0,
    predatorResult.quality || null,
    predatorResult.directionBias || null,
    predatorResult.longPoints || 0,
    predatorResult.shortPoints || 0,
    JSON.stringify(predatorResult.triggers || []),
    JSON.stringify(predatorResult.disqualifiers || []),
    sonnetCalled ? 1 : 0,
    analysisId,
    tradeId,
    predatorResult.reasonText || null
  );
}

function saveTrade(trade) {
  const stmt = getDb().prepare(`
    INSERT INTO trades (direction, leverage, entry_price, stop_loss, take_profit_1,
      take_profit_2, position_size_usd, confidence, reasoning, prediction_id, manual_entry)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return stmt.run(
    trade.direction, trade.leverage, trade.entry_price, trade.stop_loss,
    trade.take_profit_1, trade.take_profit_2, trade.position_size_usd,
    trade.confidence, trade.reasoning,
    trade.prediction_id || null,
    trade.manual_entry ? 1 : 0
  );
}

// OBSERVER MODE — find the most recent prediction matching a LONG/SHORT direction
// within a time window, that hasn't already been linked to a trade.
// direction: 'LONG' → matches predictions where direction='UP'
//            'SHORT' → matches predictions where direction='DOWN'
function findRecentUnmatchedPrediction(tradeDirection, maxAgeHours = 6) {
  const predDirection = tradeDirection === 'LONG' ? 'UP' : tradeDirection === 'SHORT' ? 'DOWN' : null;
  if (!predDirection) return null;
  const cutoffIso = new Date(Date.now() - maxAgeHours * 3600 * 1000).toISOString().replace('T', ' ').replace('Z', '');
  const row = getDb().prepare(`
    SELECT p.*
    FROM predictions p
    LEFT JOIN trades t ON t.prediction_id = p.id
    WHERE p.direction = ?
      AND p.created_at >= ?
      AND t.id IS NULL
    ORDER BY p.id DESC
    LIMIT 1
  `).get(predDirection, cutoffIso);
  return row || null;
}

function closeTrade(id, closePrice, pnlUsd, pnlPct, fees, closeReason) {
  getDb().prepare(`
    UPDATE trades SET status = 'closed', close_price = ?, pnl_usd = ?, pnl_pct = ?, fees = ?, close_reason = ?, closed_at = datetime('now')
    WHERE id = ?
  `).run(closePrice, pnlUsd, pnlPct, fees || 0, closeReason || null, id);
}

function getOpenTrade() {
  return getDb().prepare('SELECT * FROM trades WHERE status = ? ORDER BY id DESC LIMIT 1').get('open');
}

function getRecentTrades(limit = 10) {
  return getDb().prepare('SELECT * FROM trades ORDER BY id DESC LIMIT ?').all(limit);
}

function getTotalPnl() {
  const row = getDb().prepare('SELECT COALESCE(SUM(pnl_usd), 0) as total FROM trades WHERE status = ?').get('closed');
  return row.total;
}

function getTodayPnl() {
  // P&L of all trades closed today (EDT timezone = UTC-4)
  const row = getDb().prepare(`
    SELECT COALESCE(SUM(pnl_usd), 0) as total
    FROM trades
    WHERE status = 'closed'
    AND datetime(created_at) >= datetime('now', '-4 hours', 'start of day', '+4 hours')
  `).get();
  return row.total;
}

function getLastClosedTrades(limit = 3) {
  return getDb().prepare('SELECT * FROM trades WHERE status = ? ORDER BY id DESC LIMIT ?').all('closed', limit);
}

// V7: Edge Decay Tracker — rolling stats on last N closed trades
function getEdgeDecay(lastN = 20) {
  const rawTrades = getDb().prepare('SELECT * FROM trades WHERE status = ? ORDER BY id DESC LIMIT ?').all('closed', lastN * 2);
  const trades = rawTrades.filter(t => !t.is_bug).slice(0, lastN);
  if (trades.length < 5) return { sufficient_data: false };

  const wins = trades.filter(t => t.pnl_usd > 0);
  const rollingWinRate = wins.length / trades.length;
  const totalPnl = trades.reduce((sum, t) => sum + (t.pnl_usd || 0), 0);
  const avgPnl = totalPnl / trades.length;

  // Expectancy = (winRate * avgWin) - (lossRate * avgLoss)
  const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.pnl_usd, 0) / wins.length : 0;
  const losses = trades.filter(t => t.pnl_usd <= 0);
  const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((s, t) => s + t.pnl_usd, 0) / losses.length) : 0;
  const expectancy = (rollingWinRate * avgWin) - ((1 - rollingWinRate) * avgLoss);

  const decayDetected = rollingWinRate < 0.30 || expectancy < 0;

  return {
    sufficient_data: true,
    trades_analyzed: trades.length,
    rolling_winrate: parseFloat(rollingWinRate.toFixed(3)),
    rolling_expectancy: parseFloat(expectancy.toFixed(4)),
    avg_pnl: parseFloat(avgPnl.toFixed(4)),
    decay_detected: decayDetected,
    size_multiplier: decayDetected ? 0.5 : 1.0
  };
}

// LLM pricing per model (USD per 1M tokens) — input / output
const LLM_PRICING = {
  'anthropic/claude-sonnet-4':       { input: 3.00, output: 15.00 },
  'anthropic/claude-sonnet-4-6':     { input: 3.00, output: 15.00 },
  'anthropic/claude-3.5-sonnet':       { input: 3.00, output: 15.00 },
  'google/gemini-2.0-flash-001':       { input: 0.10, output: 0.40 },
  'google/gemini-2.0-flash-lite-001':  { input: 0.075, output: 0.30 },
  'google/gemini-2.5-flash':           { input: 0.30, output: 2.50 },
  'openai/gpt-4o-mini':               { input: 0.15, output: 0.60 },
  'openai/gpt-4.1-mini':              { input: 0.40, output: 1.60 },
  'openai/gpt-4.1-nano':              { input: 0.10, output: 0.40 },
};

function calcLlmCost(model, tokensIn, tokensOut) {
  const pricing = LLM_PRICING[model] || { input: 3.00, output: 15.00 }; // default to expensive
  return (tokensIn / 1_000_000) * pricing.input + (tokensOut / 1_000_000) * pricing.output;
}

function saveAnalysis(rawData, decision, executed, llmInfo = {}) {
  const db = getDb();
  const model = llmInfo.model || null;
  const tokensIn = llmInfo.usage?.prompt_tokens || 0;
  const tokensOut = llmInfo.usage?.completion_tokens || 0;
  const cost = model ? calcLlmCost(model, tokensIn, tokensOut) : 0;

  // V7.1: Track if this was a forced directional trade
  const forcedDirection = decision.forced_direction ? 1 : 0;

  db.prepare(`
    INSERT INTO analyses (raw_data, decision, executed, model, tokens_in, tokens_out, llm_cost_usd, forced_direction)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(JSON.stringify(rawData), JSON.stringify(decision), executed ? 1 : 0, model, tokensIn, tokensOut, cost, forcedDirection);

  if (cost > 0) {
    console.log(`[MEMORY] LLM cost: $${cost.toFixed(6)} (${model}, ${tokensIn}+${tokensOut} tokens)`);
  }

  // Cleanup: keep max 500 analyses
  const count = db.prepare('SELECT COUNT(*) as c FROM analyses').get().c;
  if (count > 500) {
    db.prepare('DELETE FROM analyses WHERE id NOT IN (SELECT id FROM analyses ORDER BY id DESC LIMIT 500)').run();
    console.log(`[MEMORY] Cleaned ${count - 500} old analyses (kept 500)`);
  }
}

function saveLlmCost(callType, model, usage, tradeId = null) {
  const db = getDb();
  const tokensIn = usage?.prompt_tokens || 0;
  const tokensOut = usage?.completion_tokens || 0;
  const cost = calcLlmCost(model, tokensIn, tokensOut);
  db.prepare(`
    INSERT INTO llm_costs (call_type, model, tokens_in, tokens_out, cost_usd, trade_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(callType, model, tokensIn, tokensOut, cost, tradeId);
  console.log(`[COST] ${callType}: $${cost.toFixed(6)} (${model}, ${tokensIn}+${tokensOut} tokens)`);
  return cost;
}

function getCostStats() {
  const db = getDb();
  // Analysis costs (Sonnet)
  const llmTotal = db.prepare('SELECT COALESCE(SUM(llm_cost_usd), 0) as total, COUNT(*) as calls FROM analyses WHERE llm_cost_usd > 0').get();
  const llmToday = db.prepare(`
    SELECT COALESCE(SUM(llm_cost_usd), 0) as total, COUNT(*) as calls
    FROM analyses WHERE llm_cost_usd > 0 AND created_at >= date('now', 'start of day')
  `).get();

  // All LLM costs from llm_costs table (Flash, GPT-4.1 Mini, etc)
  const flashTotal = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) as total, COUNT(*) as calls FROM llm_costs WHERE model LIKE '%flash%' OR model LIKE '%gemini%'").get();
  const flashToday = db.prepare(`
    SELECT COALESCE(SUM(cost_usd), 0) as total, COUNT(*) as calls
    FROM llm_costs WHERE (model LIKE '%flash%' OR model LIKE '%gemini%') AND created_at >= date('now', 'start of day')
  `).get();
  const gptTotal = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) as total, COUNT(*) as calls FROM llm_costs WHERE model LIKE '%gpt%' OR model LIKE '%openai%'").get();
  const gptToday = db.prepare(`
    SELECT COALESCE(SUM(cost_usd), 0) as total, COUNT(*) as calls
    FROM llm_costs WHERE (model LIKE '%gpt%' OR model LIKE '%openai%') AND created_at >= date('now', 'start of day')
  `).get();
  const allLlmCostsTotal = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) as total, COUNT(*) as calls FROM llm_costs').get();
  const allLlmCostsToday = db.prepare(`
    SELECT COALESCE(SUM(cost_usd), 0) as total, COUNT(*) as calls
    FROM llm_costs WHERE created_at >= date('now', 'start of day')
  `).get();
  const flashByType = db.prepare(`
    SELECT call_type, COALESCE(SUM(cost_usd), 0) as total, COUNT(*) as calls
    FROM llm_costs GROUP BY call_type
  `).all();

  const feesTotal = db.prepare("SELECT COALESCE(SUM(fees), 0) as total FROM trades WHERE status='closed'").get();
  const perTrade = db.prepare(`
    SELECT t.id, t.created_at, t.fees, t.pnl_usd,
      (SELECT COALESCE(SUM(a.llm_cost_usd), 0) FROM analyses a
       WHERE a.created_at BETWEEN datetime(t.created_at, '-1 hour') AND t.created_at AND a.llm_cost_usd > 0
      ) as llm_cost,
      (SELECT COALESCE(SUM(lc.cost_usd), 0) FROM llm_costs lc
       WHERE lc.trade_id = t.id
      ) as flash_cost
    FROM trades t WHERE t.status='closed' ORDER BY t.id DESC LIMIT 10
  `).all();

  const pnlData = db.prepare("SELECT COALESCE(SUM(pnl_usd), 0) as total FROM trades WHERE status='closed'").get();
  const allLlmTotalUsd = llmTotal.total + allLlmCostsTotal.total;
  const totalCosts = allLlmTotalUsd + feesTotal.total;
  const netProfit = pnlData.total - totalCosts;

  return {
    pnl_brut: pnlData.total,
    llm: {
      total: allLlmTotalUsd,
      calls: llmTotal.calls + allLlmCostsTotal.calls,
      today: llmToday.total + allLlmCostsToday.total,
      today_calls: llmToday.calls + allLlmCostsToday.calls,
      // Breakdown
      sonnet: { total: llmTotal.total, calls: llmTotal.calls, today: llmToday.total },
      flash: { total: flashTotal.total, calls: flashTotal.calls, today: flashToday.total, by_type: {} },
      gpt: { total: gptTotal.total, calls: gptTotal.calls, today: gptToday.total }
    },
    trading_fees: { total: feesTotal.total },
    total_costs: totalCosts,
    net_profit: netProfit,
    per_trade: perTrade.map(t => ({
      id: t.id,
      date: t.created_at,
      pnl: t.pnl_usd || 0,
      trading_fee: t.fees || 0,
      llm_cost: (t.llm_cost || 0) + (t.flash_cost || 0),
      cost_total: (t.fees || 0) + (t.llm_cost || 0) + (t.flash_cost || 0)
    }))
  };
}

function getRecentAnalyses(limit = 5) {
  return getDb().prepare('SELECT * FROM analyses ORDER BY id DESC LIMIT ?').all(limit);
}

// ── V6: Predictions tracking ──────────────────────────────────────
// Save a prediction emitted by the LLM at a given run
function savePrediction(prediction, analysisId, priceNow, regime) {
  if (!prediction || !prediction.direction) return null;
  const stmt = getDb().prepare(`
    INSERT INTO predictions (analysis_id, direction, target_price, time_window_hours, confidence, price_at_prediction, market_regime)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const res = stmt.run(
    analysisId || null,
    prediction.direction,
    prediction.target_price || null,
    prediction.time_window_hours || null,
    prediction.confidence || null,
    priceNow || null,
    regime || null
  );
  return res.lastInsertRowid;
}

// Resolve all unresolved predictions whose time window has passed,
// comparing with a given current price. Returns an array of resolution summaries.
function resolveDuePredictions(currentPrice) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM predictions WHERE resolved = 0').all();
  const now = Date.now();
  const resolved = [];
  for (const p of rows) {
    if (!p.created_at || !p.time_window_hours) continue;
    const createdTs = p.created_at.endsWith('Z') ? p.created_at : p.created_at + 'Z';
    const createdMs = new Date(createdTs).getTime();
    const windowMs = p.time_window_hours * 3600 * 1000;
    if (now - createdMs < windowMs) continue; // not due yet
    if (!p.price_at_prediction || !currentPrice) continue;

    const priceDelta = currentPrice - p.price_at_prediction;
    const pctDelta = (priceDelta / p.price_at_prediction) * 100;

    // Direction check
    let dirCorrect = 0;
    if (p.direction === 'UP' && priceDelta > 0) dirCorrect = 1;
    else if (p.direction === 'DOWN' && priceDelta < 0) dirCorrect = 1;
    else if (p.direction === 'NEUTRAL' && Math.abs(pctDelta) < 0.5) dirCorrect = 1;

    // Target hit check (within 50% of target distance)
    let targetHit = 0;
    if (p.target_price && p.price_at_prediction) {
      const targetDist = p.target_price - p.price_at_prediction;
      const actualDist = priceDelta;
      // Hit if we reached at least the target (same sign, magnitude >= target)
      if (targetDist !== 0 && Math.sign(actualDist) === Math.sign(targetDist) &&
          Math.abs(actualDist) >= Math.abs(targetDist) * 0.9) {
        targetHit = 1;
      }
    }

    // Timing: correct if within the window (we're at or just past it)
    const timingCorrect = dirCorrect;

    // Accuracy score: weighted
    let score = 0;
    if (dirCorrect) score += 40;
    if (targetHit) score += 40;
    if (timingCorrect) score += 20;

    db.prepare(`
      UPDATE predictions
      SET resolved = 1, resolved_at = CURRENT_TIMESTAMP, price_at_resolution = ?,
          direction_correct = ?, target_hit = ?, timing_correct = ?, accuracy_score = ?
      WHERE id = ?
    `).run(currentPrice, dirCorrect, targetHit, timingCorrect, score, p.id);

    resolved.push({
      id: p.id, direction: p.direction, target: p.target_price,
      price_at_prediction: p.price_at_prediction, price_now: currentPrice,
      direction_correct: !!dirCorrect, target_hit: !!targetHit, accuracy_score: score,
      market_regime: p.market_regime
    });
  }
  return resolved;
}

// Return prediction accuracy grouped by market regime (for dashboard + edge)
function getPredictionAccuracyByRegime() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT market_regime, COUNT(*) as total, SUM(direction_correct) as dir_ok,
           SUM(target_hit) as target_ok, AVG(accuracy_score) as avg_score
    FROM predictions WHERE resolved = 1
    GROUP BY market_regime
  `).all();
  return rows.map(r => ({
    regime: r.market_regime || 'unknown',
    total: r.total,
    direction_accuracy: r.total > 0 ? ((r.dir_ok / r.total) * 100).toFixed(1) : '0',
    target_accuracy: r.total > 0 ? ((r.target_ok / r.total) * 100).toFixed(1) : '0',
    avg_score: r.avg_score ? r.avg_score.toFixed(1) : '0'
  }));
}

// Get most recent unresolved predictions (for dashboard display)
function getRecentPredictions(limit = 20) {
  return getDb().prepare('SELECT * FROM predictions ORDER BY id DESC LIMIT ?').all(limit);
}

// ── V6: Post-trade critique storage ────────────────────────────────
function savePostTradeCritique(tradeId, critique) {
  if (!critique) return;
  getDb().prepare(`
    INSERT INTO post_trade_critiques (trade_id, what_was_correct, what_was_missed, source_overweighted, source_underweighted, lesson)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    tradeId,
    critique.what_was_correct || null,
    critique.what_was_missed || null,
    critique.source_overweighted || null,
    critique.source_underweighted || null,
    critique.lesson || null
  );
}

function getRecentLessons(limit = 3) {
  return getDb().prepare('SELECT lesson, what_was_missed, created_at FROM post_trade_critiques WHERE lesson IS NOT NULL ORDER BY id DESC LIMIT ?').all(limit);
}

// ── V6: Source reliability tracking ────────────────────────────────
// Record which sources were prioritized by the LLM for a given trade
function recordSourceAttribution(tradeId, sourcesPrioritized) {
  if (!Array.isArray(sourcesPrioritized) || !sourcesPrioritized.length) return;
  const stmt = getDb().prepare('INSERT INTO source_attributions (trade_id, source_name, was_prioritized, trade_outcome) VALUES (?, ?, ?, ?)');
  for (const src of sourcesPrioritized) {
    const normalized = String(src).toLowerCase().replace(/[\s-]+/g, '_');
    stmt.run(tradeId, normalized, 1, 'pending');
  }
}

// Update outcome when a trade closes (win/loss)
function updateSourceAttributionOutcome(tradeId, outcome) {
  getDb().prepare('UPDATE source_attributions SET trade_outcome = ? WHERE trade_id = ?').run(outcome, tradeId);
}

// Compute reliability score per source over last N trades
function getSourceReliability(lastNTrades = 30) {
  const db = getDb();
  // Get the last N trade IDs (closed only)
  const trades = db.prepare(`SELECT id FROM trades WHERE status = 'closed' AND (is_bug IS NULL OR is_bug = 0) ORDER BY id DESC LIMIT ?`).all(lastNTrades);
  if (!trades.length) return {};
  const ids = trades.map(t => t.id);
  const placeholders = ids.map(() => '?').join(',');
  const attrs = db.prepare(`SELECT source_name, trade_outcome FROM source_attributions WHERE trade_id IN (${placeholders})`).all(...ids);
  const byName = {};
  for (const a of attrs) {
    if (!byName[a.source_name]) byName[a.source_name] = { wins: 0, losses: 0 };
    if (a.trade_outcome === 'win') byName[a.source_name].wins++;
    else if (a.trade_outcome === 'loss') byName[a.source_name].losses++;
  }
  const result = {};
  for (const [src, counts] of Object.entries(byName)) {
    const total = counts.wins + counts.losses;
    if (total > 0) {
      result[src] = parseFloat((counts.wins / total).toFixed(2));
    }
  }
  return result;
}

// ── V5: Contexte recent pour injection dans le prompt LLM ──────────
// Retourne les dernieres decisions + skip_streak + recurring reason + heures depuis dernier trade
// Strip the verbose Predator engine state dump from skip_reason.
// Le dump complet est deja visible dans le predatorBlock du run courant — pas besoin
// de le dupliquer dans l'historique des 5 dernieres decisions.
function cleanSkipReason(s) {
  if (!s) return null;
  let cleaned = s
    .replace(/\[PREDATOR[^\]]*\]/g, '')
    .replace(/\[ANALYSE_ONLY\]/g, '')
    .replace(/\[AUTO-SKIP\]/g, '')
    .replace(/quality=\w+\s*/g, '')
    .replace(/score=[\d.-]+\s*/g, '')
    .replace(/bias=\w+\([^)]*\)\s*/g, '')
    .replace(/\|\s*[A-Z0-9_]+:[A-Z0-9_]+\(\d+pt\)/g, '')
    .replace(/\|\s*DISQ:\[[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\s*\|\s*/, '')
    .trim();
  if (!cleaned) return '[predator_bypass]';
  return cleaned.slice(0, 120);
}

function getRecentContextForPrompt(limit = 5) {
  const db = getDb();
  const rows = db.prepare('SELECT id, created_at, raw_data, decision FROM analyses ORDER BY id DESC LIMIT ?').all(limit);

  const recent_decisions = [];
  for (const r of rows) {
    let dec = {}; let raw = {};
    try { dec = JSON.parse(r.decision || '{}'); } catch {}
    try { raw = JSON.parse(r.raw_data || '{}'); } catch {}
    recent_decisions.push({
      timestamp: r.created_at,
      action: dec.action || dec.direction || 'UNKNOWN',
      confidence: dec.confidence ?? null,
      skip_reason: cleanSkipReason(dec.skip_reason),
      price_btc: raw?.price?.price ?? null,
      market_regime: dec.market_regime || null,
      reasoning_short: (dec.reasoning || '').replace(/\s+/g, ' ').slice(0, 80)
    });
  }

  // Skip streak: consecutive SKIP actions at the top
  let skip_streak = 0;
  for (const d of recent_decisions) {
    if (d.action === 'SKIP') skip_streak++;
    else break;
  }

  // Recurring skip reason: most common short signature in the skip streak
  let recurring_skip_reason = null;
  if (skip_streak >= 2) {
    const counts = {};
    for (let i = 0; i < skip_streak; i++) {
      const rsn = (recent_decisions[i].skip_reason || recent_decisions[i].reasoning_short || '').toLowerCase();
      // Signature courte: premiers mots-cles
      const sig = rsn.includes('ema200') ? 'EMA200 filter'
        : rsn.includes('r:r') || rsn.includes('rr ') ? 'R:R insuffisant'
        : rsn.includes('confidence') ? 'Confidence basse'
        : rsn.includes('volume delta') || rsn.includes('delta') ? 'Volume delta'
        : rsn.includes('funding') ? 'Funding extreme'
        : rsn.includes('macro') ? 'Macro event'
        : rsn.slice(0, 40) || 'autre';
      counts[sig] = (counts[sig] || 0) + 1;
    }
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 2) recurring_skip_reason = top[0];
  }

  // Heures depuis dernier trade execute (status any, derniere entree dans trades)
  let time_since_last_trade_hours = null;
  const lastTrade = db.prepare('SELECT created_at FROM trades ORDER BY id DESC LIMIT 1').get();
  if (lastTrade?.created_at) {
    const ts = lastTrade.created_at;
    const t = new Date(ts.endsWith('Z') ? ts : ts + 'Z').getTime();
    time_since_last_trade_hours = parseFloat(((Date.now() - t) / 3600000).toFixed(1));
  }

  // recent_lessons : SUPPRIME (etait duplique 3x : ici + consolidatedLessons + learningContext
  // dans le user message d'analyst.js qui injecte les 10 dernieres critiques en format compact).
  // La fusion long-terme reste dans consolidatedLessons (memoire canonique).

  // V6: last resolved prediction result (for transparency to LLM)
  let last_prediction_result = null;
  try {
    const r = db.prepare('SELECT * FROM predictions WHERE resolved = 1 ORDER BY id DESC LIMIT 1').get();
    if (r) {
      last_prediction_result = {
        direction: r.direction,
        target_price: r.target_price,
        price_at_prediction: r.price_at_prediction,
        price_at_resolution: r.price_at_resolution,
        direction_correct: !!r.direction_correct,
        target_hit: !!r.target_hit,
        accuracy_score: r.accuracy_score
      };
    }
  } catch {}

  return { recent_decisions, skip_streak, recurring_skip_reason, time_since_last_trade_hours, last_prediction_result };
}

// ── V5: Deltas T vs T-1 pour les indicateurs cles ──────────────────
// Compare current marketData avec le raw_data de la derniere analyse en DB
function computeDeltasVsPrevious(currentMarketData) {
  const db = getDb();
  const prev = db.prepare('SELECT raw_data FROM analyses ORDER BY id DESC LIMIT 1').get();
  if (!prev?.raw_data) return null;
  let prevData;
  try { prevData = JSON.parse(prev.raw_data); } catch { return null; }

  function pack(label, cur, pv, trendPositive = true) {
    if (cur == null || pv == null) return null;
    const delta = cur - pv;
    const absDelta = Math.abs(delta);
    let trend = 'STABLE';
    if (absDelta > 0) {
      if (delta > 0) trend = trendPositive ? 'RISING' : 'BULLISH_SHIFT';
      else trend = trendPositive ? 'DECLINING' : 'BEARISH_SHIFT';
    }
    return { current: cur, previous: pv, delta: parseFloat(delta.toFixed(4)), trend };
  }

  const out = {};
  out.price_btc = pack('price_btc',
    currentMarketData?.price?.price,
    prevData?.price?.price, true);

  out.rsi_1h = pack('rsi_1h',
    currentMarketData?.price?.timeframes?.['1h']?.rsi,
    prevData?.price?.timeframes?.['1h']?.rsi, true);

  out.rsi_4h = pack('rsi_4h',
    currentMarketData?.price?.timeframes?.['4h']?.rsi,
    prevData?.price?.timeframes?.['4h']?.rsi, true);

  out.volume_delta_24h = pack('volume_delta_24h',
    currentMarketData?.volumeDelta?.cumulativeDelta24h,
    prevData?.volumeDelta?.cumulativeDelta24h, false);

  out.funding_rate = pack('funding_rate',
    parseFloat(currentMarketData?.openInterest?.fundingRate ?? 'NaN'),
    parseFloat(prevData?.openInterest?.fundingRate ?? 'NaN'), true);

  out.open_interest_btc = pack('open_interest_btc',
    parseFloat(currentMarketData?.openInterest?.openInterestBTC ?? 'NaN'),
    parseFloat(prevData?.openInterest?.openInterestBTC ?? 'NaN'), true);

  out.orderbook_imbalance = pack('orderbook_imbalance',
    parseFloat(currentMarketData?.orderbook?.bidAskImbalance ?? 'NaN'),
    parseFloat(prevData?.orderbook?.bidAskImbalance ?? 'NaN'), true);

  // Timestamp du run precedent (pour l'info)
  const prevTs = db.prepare('SELECT created_at FROM analyses ORDER BY id DESC LIMIT 1').get()?.created_at;
  return { previous_run_at: prevTs || null, indicators: out };
}

function getEdgeStats() {
  const db = getDb();
  const tranches = [
    { label: '60-65%', min: 60, max: 64 },
    { label: '65-70%', min: 65, max: 69 },
    { label: '70-75%', min: 70, max: 74 },
    { label: '75%+',   min: 75, max: 100 }
  ];

  return tranches.map(t => {
    const trades = db.prepare(
      'SELECT pnl_usd, entry_price, close_price, stop_loss, take_profit_1, direction FROM trades WHERE status = ? AND (is_bug IS NULL OR is_bug = 0) AND confidence >= ? AND confidence <= ?'
    ).all('closed', t.min, t.max);

    const total = trades.length;
    const wins = trades.filter(tr => tr.pnl_usd > 0).length;
    const winRate = total > 0 ? (wins / total * 100).toFixed(1) : '-';
    const totalPnl = trades.reduce((sum, tr) => sum + (tr.pnl_usd || 0), 0);

    // Average realized R:R
    let avgRR = '-';
    if (total > 0) {
      const rrs = trades.map(tr => {
        const slDist = Math.abs(tr.entry_price - tr.stop_loss);
        if (slDist === 0) return 0;
        const realizedDist = tr.direction === 'LONG'
          ? tr.close_price - tr.entry_price
          : tr.entry_price - tr.close_price;
        return realizedDist / slDist;
      });
      avgRR = (rrs.reduce((a, b) => a + b, 0) / rrs.length).toFixed(2);
    }

    return { label: t.label, total, wins, losses: total - wins, winRate, avgRR, totalPnl: totalPnl.toFixed(2) };
  });
}

// ── Oracle Wallets ────────────────────────────────────────────────────
function getWallet(email) {
  const db = getDb();
  const e = email.toLowerCase().trim();
  let wallet = db.prepare('SELECT * FROM oracle_wallets WHERE email = ?').get(e);
  if (!wallet) {
    db.prepare('INSERT INTO oracle_wallets (email) VALUES (?)').run(e);
    wallet = db.prepare('SELECT * FROM oracle_wallets WHERE email = ?').get(e);
  }
  return wallet;
}

function creditGC(email, amount, description, referenceId) {
  const db = getDb();
  const e = email.toLowerCase().trim();
  getWallet(e); // ensure exists
  db.transaction(() => {
    db.prepare('UPDATE oracle_wallets SET balance_gc = balance_gc + ? WHERE email = ?').run(amount, e);
    db.prepare('INSERT INTO oracle_transactions (email, type, amount_gc, description, reference_id) VALUES (?, ?, ?, ?, ?)')
      .run(e, 'credit', amount, description, referenceId || null);
  })();
  return getWallet(e);
}

function debitGC(email, amount, description, referenceId) {
  const db = getDb();
  const e = email.toLowerCase().trim();
  const wallet = getWallet(e);
  if (wallet.balance_gc < amount) return { ok: false, reason: 'Solde insuffisant' };
  db.transaction(() => {
    db.prepare('UPDATE oracle_wallets SET balance_gc = balance_gc - ?, total_spent_gc = total_spent_gc + ? WHERE email = ?').run(amount, amount, e);
    db.prepare('INSERT INTO oracle_transactions (email, type, amount_gc, description, reference_id) VALUES (?, ?, ?, ?, ?)')
      .run(e, 'debit', -amount, description, referenceId || null);
  })();
  return { ok: true, wallet: getWallet(e) };
}

function getTransactionHistory(email, limit = 20) {
  return getDb().prepare('SELECT * FROM oracle_transactions WHERE email = ? ORDER BY id DESC LIMIT ?')
    .all(email.toLowerCase().trim(), limit);
}

// ── Subscriptions ─────────────────────────────────────────────────────
function getActiveSubscription(email) {
  return getDb().prepare(
    "SELECT * FROM subscriptions WHERE email = ? AND status = 'active' AND expires_at > datetime('now') ORDER BY expires_at DESC LIMIT 1"
  ).get(email.toLowerCase().trim());
}

function createSubscription(email, stripeSessionId, amountUsd = 30) {
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  return getDb().prepare(
    'INSERT INTO subscriptions (email, stripe_session_id, amount_usd, expires_at) VALUES (?, ?, ?, ?)'
  ).run(email.toLowerCase().trim(), stripeSessionId, amountUsd, expiresAt);
}

function expireSubscription(id) {
  getDb().prepare("UPDATE subscriptions SET status = 'expired' WHERE id = ?").run(id);
}

// ── Community Predictions ─────────────────────────────────────────────
function submitVote(email, direction, priceAtVote) {
  const db = getDb();
  const e = email.toLowerCase().trim();
  // Check if already voted for current window (last 12h)
  const recent = db.prepare(
    "SELECT id FROM community_votes WHERE email = ? AND created_at > datetime('now', '-12 hours')"
  ).get(e);
  if (recent) return { ok: false, reason: 'Deja vote dans les 12 dernieres heures' };
  db.prepare('INSERT INTO community_votes (email, direction, price_at_vote) VALUES (?, ?, ?)').run(e, direction, priceAtVote);
  return { ok: true };
}

function resolveVotes(currentPrice) {
  const db = getDb();
  const unresolved = db.prepare("SELECT * FROM community_votes WHERE resolved = 0 AND created_at < datetime('now', '-12 hours')").all();
  const results = [];
  for (const v of unresolved) {
    const isLong = v.direction === 'LONG';
    const priceDiff = currentPrice - v.price_at_vote;
    const correct = (isLong && priceDiff > 0) || (!isLong && priceDiff < 0);
    db.prepare("UPDATE community_votes SET resolved = 1, resolved_at = datetime('now'), price_at_resolve = ?, correct = ? WHERE id = ?")
      .run(currentPrice, correct ? 1 : 0, v.id);
    results.push({ id: v.id, email: v.email, direction: v.direction, correct });
  }
  return results;
}

function getWeeklyLeaderboard(limit = 10) {
  const db = getDb();
  return db.prepare(`
    SELECT email,
      COUNT(*) as total_votes,
      SUM(CASE WHEN correct = 1 THEN 1 ELSE 0 END) as correct_votes,
      ROUND(SUM(CASE WHEN correct = 1 THEN 1.0 ELSE 0 END) / COUNT(*) * 100, 1) as accuracy
    FROM community_votes
    WHERE resolved = 1 AND created_at > datetime('now', '-7 days')
    GROUP BY email
    ORDER BY correct_votes DESC, accuracy DESC
    LIMIT ?
  `).all(limit);
}

function getVoteStats() {
  const db = getDb();
  const pending = db.prepare("SELECT direction, COUNT(*) as c FROM community_votes WHERE resolved = 0 GROUP BY direction").all();
  const total = db.prepare("SELECT COUNT(*) as c FROM community_votes WHERE resolved = 0").get();
  return { pending: pending.reduce((acc, r) => { acc[r.direction] = r.c; return acc; }, {}), total: total.c };
}

function getUserVoteStatus(email) {
  return getDb().prepare(
    "SELECT * FROM community_votes WHERE email = ? AND created_at > datetime('now', '-12 hours') ORDER BY id DESC LIMIT 1"
  ).get(email.toLowerCase().trim());
}

// ── Paper Trading ─────────────────────────────────────────────────────
function getPaperPortfolio(email) {
  const db = getDb();
  const e = email.toLowerCase().trim();
  let p = db.prepare('SELECT * FROM paper_portfolio WHERE email = ?').get(e);
  if (!p) {
    db.prepare('INSERT INTO paper_portfolio (email) VALUES (?)').run(e);
    p = db.prepare('SELECT * FROM paper_portfolio WHERE email = ?').get(e);
  }
  return p;
}

function openPaperTrade(email, direction, entryPrice, sizeUsd, leverage, stopLoss, takeProfit) {
  const db = getDb();
  const e = email.toLowerCase().trim();
  const portfolio = getPaperPortfolio(e);
  if (portfolio.balance_usd < sizeUsd) return { ok: false, reason: 'Solde papier insuffisant' };
  const existing = db.prepare("SELECT id FROM paper_trades WHERE email = ? AND status = 'open'").get(e);
  if (existing) return { ok: false, reason: 'Trade papier deja ouvert' };

  db.transaction(() => {
    db.prepare('INSERT INTO paper_trades (email, direction, entry_price, size_usd, leverage, stop_loss, take_profit) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(e, direction, entryPrice, sizeUsd, leverage || 1, stopLoss || null, takeProfit || null);
    db.prepare('UPDATE paper_portfolio SET balance_usd = balance_usd - ? WHERE email = ?').run(sizeUsd, e);
  })();
  return { ok: true, trade: db.prepare("SELECT * FROM paper_trades WHERE email = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(e) };
}

function closePaperTrade(email, closePrice, reason) {
  const db = getDb();
  const e = email.toLowerCase().trim();
  const trade = db.prepare("SELECT * FROM paper_trades WHERE email = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(e);
  if (!trade) return { ok: false, reason: 'Aucun trade papier ouvert' };

  const isLong = trade.direction === 'LONG';
  const priceDiff = isLong ? (closePrice - trade.entry_price) : (trade.entry_price - closePrice);
  const pnlPct = trade.entry_price > 0 ? (priceDiff / trade.entry_price) * 100 : 0;
  const pnlUsd = (pnlPct / 100) * trade.size_usd * (trade.leverage || 1);
  const isWin = pnlUsd > 0;

  db.transaction(() => {
    db.prepare("UPDATE paper_trades SET status = 'closed', close_price = ?, pnl_usd = ?, pnl_pct = ?, close_reason = ?, closed_at = datetime('now') WHERE id = ?")
      .run(closePrice, parseFloat(pnlUsd.toFixed(4)), parseFloat(pnlPct.toFixed(4)), reason || 'manual', trade.id);
    db.prepare('UPDATE paper_portfolio SET balance_usd = balance_usd + ? + ?, total_pnl = total_pnl + ?, total_trades = total_trades + 1, wins = wins + ? WHERE email = ?')
      .run(trade.size_usd, pnlUsd, pnlUsd, isWin ? 1 : 0, e);
  })();

  return { ok: true, pnl_usd: parseFloat(pnlUsd.toFixed(4)), pnl_pct: parseFloat(pnlPct.toFixed(4)), close_price: closePrice };
}

function getOpenPaperTrade(email) {
  return getDb().prepare("SELECT * FROM paper_trades WHERE email = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(email.toLowerCase().trim());
}

function getPaperTradeHistory(email, limit = 20) {
  return getDb().prepare('SELECT * FROM paper_trades WHERE email = ? ORDER BY id DESC LIMIT ?').all(email.toLowerCase().trim(), limit);
}

// V7.2: Performance context for LLM enrichment
function getPerformanceContext(balanceUsd) {
  const db = getDb();

  // ALL closed trades (global stats) — exclude bugged trades
  const allTrades = db.prepare("SELECT * FROM trades WHERE status = 'closed' AND (is_bug IS NULL OR is_bug = 0) ORDER BY id DESC").all();
  const allWins = allTrades.filter(t => t.pnl_usd > 0);
  const allLosses = allTrades.filter(t => t.pnl_usd <= 0);
  const totalPnl = allTrades.reduce((s, t) => s + (t.pnl_usd || 0), 0);
  const totalFees = allTrades.reduce((s, t) => s + (t.fees || 0), 0);
  const globalWinrate = allTrades.length > 0 ? parseFloat((allWins.length / allTrades.length * 100).toFixed(1)) : null;
  const globalAvgWin = allWins.length > 0 ? parseFloat((allWins.reduce((s, t) => s + t.pnl_usd, 0) / allWins.length).toFixed(4)) : null;
  const globalAvgLoss = allLosses.length > 0 ? parseFloat((allLosses.reduce((s, t) => s + t.pnl_usd, 0) / allLosses.length).toFixed(4)) : null;
  const bestTrade = allTrades.length > 0 ? Math.max(...allTrades.map(t => t.pnl_usd || 0)) : null;
  const worstTrade = allTrades.length > 0 ? Math.min(...allTrades.map(t => t.pnl_usd || 0)) : null;
  const grossWins = allWins.reduce((s, t) => s + t.pnl_usd, 0);
  const grossLosses = Math.abs(allLosses.reduce((s, t) => s + t.pnl_usd, 0));
  const profitFactor = grossLosses > 0 ? parseFloat((grossWins / grossLosses).toFixed(2)) : null;

  // Last 10 closed trades (recent window)
  const last10 = allTrades.slice(0, 10);
  const wins = last10.filter(t => t.pnl_usd > 0);
  const losses = last10.filter(t => t.pnl_usd <= 0);

  const winrateLast10 = last10.length > 0 ? parseFloat((wins.length / last10.length * 100).toFixed(1)) : null;
  const avgWin = wins.length > 0 ? parseFloat((wins.reduce((s, t) => s + t.pnl_usd, 0) / wins.length).toFixed(4)) : null;
  const avgLoss = losses.length > 0 ? parseFloat((losses.reduce((s, t) => s + t.pnl_usd, 0) / losses.length).toFixed(4)) : null;

  // Consecutive losses (from most recent)
  let consecutiveLosses = 0;
  for (const t of last10) {
    if (t.pnl_usd <= 0) consecutiveLosses++;
    else break;
  }

  // Last 5 close reasons
  const last5 = last10.slice(0, 5);
  const last3Closes = last5.map(t => {
    if (!t.pnl_usd && t.pnl_usd !== 0) return 'UNKNOWN';
    // Determine close type from pnl direction and SL/TP proximity
    const isLong = t.direction === 'LONG';
    if (t.close_price && t.stop_loss) {
      const slDist = Math.abs(t.close_price - t.stop_loss);
      const entryDist = Math.abs(t.close_price - t.entry_price);
      if (slDist < entryDist * 0.1) return 'SL';
    }
    if (t.close_price && t.take_profit_1) {
      const tpDist = Math.abs(t.close_price - t.take_profit_1);
      const entryDist = Math.abs(t.close_price - t.entry_price);
      if (tpDist < entryDist * 0.1) return 'TP';
    }
    return t.pnl_usd > 0 ? 'WIN' : 'LOSS';
  });

  // Forced trades today (V7.1 forced_direction)
  const forcedToday = db.prepare(`
    SELECT COUNT(*) as n FROM analyses
    WHERE forced_direction = 1
    AND datetime(created_at) >= datetime('now', '-4 hours', 'start of day', '+4 hours')
  `).get().n;

  // Daily risk used (sum of absolute pnl of trades opened today)
  const todayTrades = db.prepare(`
    SELECT pnl_usd FROM trades
    WHERE status = 'closed'
    AND datetime(created_at) >= datetime('now', '-4 hours', 'start of day', '+4 hours')
  `).all();
  const dailyRiskUsed = todayTrades.reduce((sum, t) => sum + Math.abs(t.pnl_usd || 0), 0);

  // Drawdown mode — weighted by global performance
  // If globally profitable (profit_factor > 1.2), be less aggressive with drawdown
  let drawdownMode = 'NORMAL';
  const globallyProfitable = profitFactor !== null && profitFactor > 1.2 && totalPnl > 0;
  if (consecutiveLosses >= 3 && !globallyProfitable) drawdownMode = 'DEFENSIVE';
  else if (consecutiveLosses >= 3 && globallyProfitable) drawdownMode = 'CAUTIOUS'; // downgrade from DEFENSIVE
  else if (consecutiveLosses >= 2 || (avgLoss && avgWin && Math.abs(avgLoss) > avgWin * 1.5)) drawdownMode = 'CAUTIOUS';

  // Current regime from last analysis
  let currentRegime = null;
  const lastAnalysis = db.prepare("SELECT decision FROM analyses ORDER BY id DESC LIMIT 1").get();
  if (lastAnalysis) {
    try {
      const dec = JSON.parse(lastAnalysis.decision);
      currentRegime = dec.market_regime || null;
    } catch {}
  }

  // Best source from source_attributions (last 10 trades)
  let bestSource = null;
  try {
    const tradeIds = last10.map(t => t.id);
    if (tradeIds.length > 0) {
      const attrs = db.prepare(`
        SELECT source_name,
          SUM(CASE WHEN trade_outcome = 'win' THEN 1 ELSE 0 END) as wins,
          COUNT(*) as total
        FROM source_attributions
        WHERE trade_id IN (${tradeIds.join(',')})
        GROUP BY source_name
        HAVING total >= 3
        ORDER BY (CAST(wins AS REAL) / total) DESC
        LIMIT 1
      `).get();
      if (attrs) bestSource = attrs.source_name;
    }
  } catch {}

  return {
    // Global (all trades)
    total_trades: allTrades.length,
    global_winrate: globalWinrate,
    global_avg_win: globalAvgWin !== null ? `$${globalAvgWin}` : null,
    global_avg_loss: globalAvgLoss !== null ? `$${globalAvgLoss}` : null,
    total_pnl: `$${totalPnl.toFixed(2)}`,
    total_fees: `$${totalFees.toFixed(2)}`,
    net_pnl: `$${(totalPnl - totalFees).toFixed(2)}`,
    best_trade: bestTrade !== null ? `$${bestTrade.toFixed(2)}` : null,
    worst_trade: worstTrade !== null ? `$${worstTrade.toFixed(2)}` : null,
    profit_factor: profitFactor,
    // Recent (last 10)
    capital: parseFloat(balanceUsd.toFixed(2)),
    daily_risk_used: `${dailyRiskUsed.toFixed(2)} / 2.50`,
    drawdown_mode: drawdownMode,
    winrate_last10: winrateLast10,
    avg_win_last10: avgWin !== null ? `$${avgWin}` : null,
    avg_loss_last10: avgLoss !== null ? `$${avgLoss}` : null,
    consecutive_losses: consecutiveLosses,
    last5_closes: last3Closes,
    forced_trades_today: forcedToday,
    current_regime: currentRegime,
    best_source_last10: bestSource
  };
}

module.exports = {
  getDb, saveTrade, closeTrade, getOpenTrade, getRecentTrades,
  getTotalPnl, getTodayPnl, getLastClosedTrades, getEdgeDecay,
  saveAnalysis, getRecentAnalyses, getEdgeStats,
  getRecentContextForPrompt, computeDeltasVsPrevious,
  getPerformanceContext,
  // V6
  savePrediction, resolveDuePredictions, getPredictionAccuracyByRegime, getRecentPredictions,
  findRecentUnmatchedPrediction,
  savePostTradeCritique, getRecentLessons,
  recordSourceAttribution, updateSourceAttributionOutcome, getSourceReliability,
  // V7 costs
  getCostStats, calcLlmCost, saveLlmCost,
  // Subscriptions
  getActiveSubscription, createSubscription, expireSubscription,
  // Wallets
  getWallet, creditGC, debitGC, getTransactionHistory,
  // Paper Trading
  getPaperPortfolio, openPaperTrade, closePaperTrade, getOpenPaperTrade, getPaperTradeHistory,
  // Community Predictions
  submitVote, resolveVotes, getWeeklyLeaderboard, getVoteStats, getUserVoteStatus,
  // Predator Engine V3
  savePredatorDecision
};
