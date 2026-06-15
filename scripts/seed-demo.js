/**
 * Oracle — Demo Data Seeder
 *
 * Creates a realistic demo dataset in data/trading.db so the dashboard
 * shows something meaningful on a fresh clone.
 *
 * Usage: npm run seed
 *
 * Safe to re-run: skips if demo data already exists.
 * Does NOT overwrite real trade history.
 */

'use strict';

const path = require('path');
const Database = require('better-sqlite3');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'trading.db');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);

// Create tables if they don't exist
db.exec(`
  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    direction TEXT,
    leverage INTEGER DEFAULT 3,
    entry_price REAL,
    stop_loss REAL,
    take_profit_1 REAL,
    take_profit_2 REAL,
    position_size_usd REAL DEFAULT 60,
    confidence INTEGER,
    reasoning TEXT,
    status TEXT DEFAULT 'open',
    close_price REAL,
    pnl_usd REAL,
    pnl_pct REAL,
    fees REAL DEFAULT 0,
    close_reason TEXT,
    sources_prioritized TEXT,
    is_bug INTEGER DEFAULT 0,
    closed_at TEXT,
    prediction_id INTEGER,
    manual_entry INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS analyses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    raw_data TEXT,
    decision TEXT,
    executed INTEGER DEFAULT 0,
    model TEXT,
    tokens_in INTEGER,
    tokens_out INTEGER,
    llm_cost_usd REAL DEFAULT 0,
    forced_direction TEXT
  );

  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT DEFAULT CURRENT_TIMESTAMP,
    type TEXT DEFAULT 'main',
    result TEXT,
    detail TEXT,
    duration_ms INTEGER
  );
`);

// Skip if real data exists
const existing = db.prepare('SELECT COUNT(*) as n FROM trades WHERE is_bug = 0').get();
if (existing.n > 0) {
  console.log(`[SEED] ${existing.n} trades already exist — skipping. Delete data/trading.db to reset.`);
  process.exit(0);
}

console.log('[SEED] Creating demo dataset...');

// ── Demo Trades ───────────────────────────────────────────────────────────────
const demoTrades = [
  {
    created_at: '2026-05-28 04:32:11',
    direction: 'SHORT', leverage: 3, entry_price: 68420, stop_loss: 68810,
    take_profit_1: 67480, position_size_usd: 60, confidence: 64,
    reasoning: 'RSI 1h overbought at 74. OB ask-heavy (imbalance 0.88). VD 1h selling pressure. Liquidity cluster SHORT at 67,500. Funding slightly positive = longs paying. Setup B counter-trend.',
    status: 'closed', close_price: 67512, pnl_usd: 1.84, pnl_pct: 3.07,
    fees: 0.14, close_reason: 'take_profit', closed_at: '2026-05-28 09:17:44'
  },
  {
    created_at: '2026-05-29 08:31:52',
    direction: 'LONG', leverage: 3, entry_price: 67210, stop_loss: 66895,
    take_profit_1: 67960, position_size_usd: 60, confidence: 61,
    reasoning: 'BULLISH_DIVERGENCE on 1h RSI vs price. VD spike +2.3 BTC buy pressure. BB squeeze ratio 0.72 — breakout setup. Liq sweep below 67,100 already done. Bias LONG for Asia-London transition.',
    status: 'closed', close_price: 66918, pnl_usd: -1.07, pnl_pct: -1.78,
    fees: 0.13, close_reason: 'stop_loss', closed_at: '2026-05-29 11:04:23'
  },
  {
    created_at: '2026-05-30 12:30:44',
    direction: 'SHORT', leverage: 3, entry_price: 69150, stop_loss: 69540,
    take_profit_1: 68210, position_size_usd: 60, confidence: 67,
    reasoning: 'Distribution top pattern. OB delta -18.3% (ask dominance). VD 4h negative divergence. Large spoofing BID at 69,080 detected — fade signal. Macro: no high-impact event next 6h. Fear&Greed 22 (Extreme Fear) = distribution phase.',
    status: 'closed', close_price: 68224, pnl_usd: 1.77, pnl_pct: 2.95,
    fees: 0.14, close_reason: 'take_profit', closed_at: '2026-05-30 18:52:17'
  },
  {
    created_at: '2026-05-31 20:31:08',
    direction: 'LONG', leverage: 3, entry_price: 67880, stop_loss: 67565,
    take_profit_1: 68630, position_size_usd: 60, confidence: 58,
    reasoning: 'Support retest at 67,850 EMA200 1h. Funding negative -0.012% = shorts paying, squeeze risk. L/S ratio 0.71 (shorts dominant) — contrarian signal. Low volatility: ATR ratio 0.82.',
    status: 'closed', close_price: 68618, pnl_usd: 1.79, pnl_pct: 2.98,
    fees: 0.13, close_reason: 'take_profit', closed_at: '2026-06-01 03:14:55'
  },
  {
    created_at: '2026-06-01 16:31:33',
    direction: 'SHORT', leverage: 3, entry_price: 70340, stop_loss: 70730,
    take_profit_1: 69400, position_size_usd: 60, confidence: 63,
    reasoning: 'Rejection at 70,300 resistance (prior HTF level). OB imbalance 0.91 ask-heavy. Funding +0.019% — longs paying significantly. PREDATOR score LOW. Shadow CONSERVATIVE=SKIP, factored in sizing. R:R 2.4:1.',
    status: 'closed', close_price: 70718, pnl_usd: -1.08, pnl_pct: -1.80,
    fees: 0.14, close_reason: 'stop_loss', closed_at: '2026-06-01 20:09:42'
  },
  {
    created_at: '2026-06-02 04:30:57',
    direction: 'LONG', leverage: 3, entry_price: 69580, stop_loss: 69265,
    take_profit_1: 70330, position_size_usd: 60, confidence: 66,
    reasoning: 'Liquidity sweep below 69,500 confirmed, quick recovery. VD 1h buying pressure 1.8 BTC with momentum 3.2x. BB position 0.18 (lower band). Asia session bullish bias -0.003 historical. Entry validated.',
    status: 'closed', close_price: 70318, pnl_usd: 1.81, pnl_pct: 3.02,
    fees: 0.13, close_reason: 'take_profit', closed_at: '2026-06-02 11:47:28'
  },
  {
    created_at: '2026-06-03 08:30:14',
    direction: 'SHORT', leverage: 3, entry_price: 71200, stop_loss: 71595,
    take_profit_1: 70260, position_size_usd: 60, confidence: 60,
    reasoning: '[QUANTUM_OVERRIDE → SHORT] Sonnet no directional conviction. Regime: RANGING. OB: NEUTRAL (imbalance 0.85). VD 1h: SELLING_PRESSURE (-0.36). BB: NO_SQUEEZE. Nearest liquidity: $287 SHORT side. Direction forced by volume_delta_fallback.',
    status: 'closed', close_price: 71578, pnl_usd: -1.07, pnl_pct: -1.78,
    fees: 0.14, close_reason: 'stop_loss', closed_at: '2026-06-03 12:22:41'
  },
  {
    created_at: '2026-06-04 12:31:02',
    direction: 'LONG', leverage: 3, entry_price: 70640, stop_loss: 70325,
    take_profit_1: 71390, position_size_usd: 60, confidence: 69,
    reasoning: 'Strong VD 1h at +4.1 BTC, momentum 5.8x vs 4h — unusual buyer spike. BULLISH_DIVERGENCE confirmed on 15m/1h. Funding neutral 0.001%. Macro calm. Fear&Greed 31 (Fear) — contrarian opportunity. Historical edge +0.3 on similar setups.',
    status: 'closed', close_price: 71377, pnl_usd: 1.82, pnl_pct: 3.03,
    fees: 0.13, close_reason: 'take_profit', closed_at: '2026-06-04 19:58:33'
  }
];

const insertTrade = db.prepare(`
  INSERT INTO trades (created_at, direction, leverage, entry_price, stop_loss, take_profit_1,
    position_size_usd, confidence, reasoning, status, close_price, pnl_usd, pnl_pct,
    fees, close_reason, is_bug, closed_at)
  VALUES (@created_at, @direction, @leverage, @entry_price, @stop_loss, @take_profit_1,
    @position_size_usd, @confidence, @reasoning, @status, @close_price, @pnl_usd, @pnl_pct,
    @fees, @close_reason, 0, @closed_at)
`);

const insertMany = db.transaction(trades => trades.forEach(t => insertTrade.run(t)));
insertMany(demoTrades);

// ── Demo Analyses ─────────────────────────────────────────────────────────────
const demoAnalyses = [
  {
    created_at: '2026-06-04 12:30:41',
    decision: JSON.stringify({
      direction: 'LONG', confidence: 69, leverage: 3,
      entry_price: 70640, stop_loss: 70325, take_profit_1: 71390,
      market_regime: 'TRENDING', rr_ratio: 2,
      reasoning: 'Strong VD 1h at +4.1 BTC, momentum 5.8x vs 4h — unusual buyer spike. BULLISH_DIVERGENCE confirmed on 15m/1h. Funding neutral 0.001%. Macro calm. Fear&Greed 31 (Fear) — contrarian opportunity.',
      signals: { ob_signal:'NEUTRAL', vd_signal:'BUYING_PRESSURE', bb_signal:'NO_SQUEEZE', market_regime:'TRENDING' }
    }),
    executed: 1, model: 'claude-sonnet-4-6', tokens_in: 14200, tokens_out: 890, llm_cost_usd: 0
  },
  {
    created_at: '2026-06-04 04:30:18',
    decision: JSON.stringify({
      direction: 'SHORT', confidence: 55, leverage: 3,
      entry_price: 70980, stop_loss: 71370, take_profit_1: 70040,
      market_regime: 'RANGING', rr_ratio: 2,
      reasoning: 'Distribution pattern attempt at 71,000 resistance. OB slightly bearish. VD flat. Low conviction — quantum distribution SHORT 55% / LONG 45%. Funding neutral.',
      skip_reason: null,
      signals: { ob_signal:'BEARISH', vd_signal:'FLAT', bb_signal:'NO_SQUEEZE', market_regime:'RANGING' }
    }),
    executed: 0, model: 'claude-sonnet-4-6', tokens_in: 13800, tokens_out: 820, llm_cost_usd: 0
  },
  {
    created_at: '2026-06-03 20:30:55',
    decision: JSON.stringify({
      direction: 'LONG', confidence: 58, leverage: 3,
      entry_price: 70870, stop_loss: 70555, take_profit_1: 71620,
      market_regime: 'RANGING', rr_ratio: 2,
      reasoning: 'Price holding above 70,800 support. Funding negative -0.008% — shorts paying, squeeze risk elevated. BB squeeze ratio 0.68. Liq LONG cluster at 71,800 = magnet.',
      signals: { ob_signal:'NEUTRAL', vd_signal:'FLAT', bb_signal:'NO_SQUEEZE', market_regime:'RANGING' }
    }),
    executed: 0, model: 'claude-sonnet-4-6', tokens_in: 14050, tokens_out: 865, llm_cost_usd: 0
  },
  {
    created_at: '2026-06-03 08:30:02',
    decision: JSON.stringify({
      direction: 'SHORT', confidence: 60, leverage: 3,
      entry_price: 71200, stop_loss: 71595, take_profit_1: 70260,
      market_regime: 'RANGING', rr_ratio: 2,
      reasoning: '[QUANTUM_OVERRIDE → SHORT] Regime: RANGING. OB: NEUTRAL (imbalance 0.85). VD 1h: SELLING_PRESSURE (-0.36). BB: NO_SQUEEZE. Nearest liquidity: $287 SHORT side. Direction forced by volume_delta_fallback.',
      skip_reason: '[QUANTUM_OVERRIDE] Sonnet attempted SKIP. Force to SHORT.',
      signals: { ob_signal:'NEUTRAL', vd_signal:'SELLING_PRESSURE', bb_signal:'NO_SQUEEZE', market_regime:'RANGING' }
    }),
    executed: 1, model: 'claude-sonnet-4-6', tokens_in: 13920, tokens_out: 780, llm_cost_usd: 0
  },
  {
    created_at: '2026-06-02 16:31:10',
    decision: JSON.stringify({
      direction: 'SHORT', confidence: 62, leverage: 3,
      entry_price: 70120, stop_loss: 70510, take_profit_1: 69180,
      market_regime: 'TRENDING', rr_ratio: 2,
      reasoning: 'Retest of broken 70,000 support turned resistance. RSI 4h declining from 68. VD 1h selling pressure -1.2 BTC. No macro event next 8h. R:R 2.4:1 valid.',
      signals: { ob_signal:'BEARISH', vd_signal:'SELLING_PRESSURE', bb_signal:'NO_SQUEEZE', market_regime:'TRENDING' }
    }),
    executed: 0, model: 'claude-sonnet-4-6', tokens_in: 14100, tokens_out: 850, llm_cost_usd: 0
  }
];

const insertAnalysis = db.prepare(`
  INSERT INTO analyses (created_at, decision, executed, model, tokens_in, tokens_out, llm_cost_usd)
  VALUES (@created_at, @decision, @executed, @model, @tokens_in, @tokens_out, @llm_cost_usd)
`);
const insertAnalysesMany = db.transaction(rows => rows.forEach(r => insertAnalysis.run(r)));
insertAnalysesMany(demoAnalyses);

// ── Demo Runs ─────────────────────────────────────────────────────────────────
const demoRuns = [
  { started_at: '2026-06-04 12:30:12', type: 'main', result: 'LONG',  detail: 'Trade #8 opened', duration_ms: 184200 },
  { started_at: '2026-06-04 04:30:01', type: 'main', result: 'SKIP',  detail: 'No position — no new trade', duration_ms: 95400 },
  { started_at: '2026-06-03 20:30:44', type: 'main', result: 'HOLD',  detail: 'Position open — holding', duration_ms: 12300 },
  { started_at: '2026-06-03 12:30:05', type: 'main', result: 'SHORT', detail: 'Trade #7 opened', duration_ms: 176800 },
  { started_at: '2026-06-03 08:30:00', type: 'main', result: 'CLOSED_BY_EXCHANGE', detail: 'Trade #6 closed — take_profit +$1.81', duration_ms: 143600 },
  { started_at: '2026-06-02 16:31:00', type: 'main', result: 'SKIP',  detail: 'No position — no new trade', duration_ms: 88700 },
  { started_at: '2026-06-02 04:30:55', type: 'main', result: 'LONG',  detail: 'Trade #6 opened', duration_ms: 191200 },
];

const insertRun = db.prepare(`
  INSERT INTO runs (started_at, type, result, detail, duration_ms)
  VALUES (@started_at, @type, @result, @detail, @duration_ms)
`);
const insertRunsMany = db.transaction(rows => rows.forEach(r => insertRun.run(r)));

// Create runs table if needed
try {
  db.exec(`CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT DEFAULT CURRENT_TIMESTAMP,
    type TEXT DEFAULT 'main',
    result TEXT,
    detail TEXT,
    duration_ms INTEGER
  )`);
  insertRunsMany(demoRuns);
} catch {}

const count = db.prepare('SELECT COUNT(*) as n FROM trades').get();
console.log(`[SEED] ✓ ${count.n} demo trades created`);
console.log(`[SEED] ✓ ${demoAnalyses.length} demo analyses created`);
console.log(`[SEED] ✓ ${demoRuns.length} demo runs created`);
console.log(`[SEED] Dashboard ready at http://localhost:3100`);
console.log(`[SEED] Note: this is demo data. Run "node src/agent.js" to generate your own.`);
