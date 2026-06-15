/**
 * Oracle — Public Dashboard Server
 *
 * Stripped-down version of server.js for open-source distribution.
 * - No Stripe, no subscriptions, no premium endpoints
 * - No auth required for local use (localhost-only by default)
 * - No Hyperliquid credentials required (uses simulated balance in Observer Mode)
 * - Reads only local SQLite (data/trading.db)
 *
 * Usage: npm run web
 * Dashboard: http://localhost:3100
 */

require("dotenv").config({ path: require("path").join(__dirname, "..", "..", ".env") });
const express = require("express");
const path = require("path");

const {
  getRecentTrades, getTotalPnl, getTodayPnl, getOpenTrade,
  getRecentAnalyses, getSourceReliability, getCostStats,
  getRecentPredictions, getPredictionAccuracyByRegime,
  getRecentLessons
} = require("../brain/memory");
const { getShadowStats } = require("../shadow/shadowTrader");
const { getRecentRuns } = require("../execution/runLog");
const { loadSkipState } = require("../execution/retryState");

const app = express();
const PORT = process.env.PORT || 3100;

// Detect which of the 3 modes we're in based on available credentials
function getSystemMode() {
  if (process.env.HL_PRIVATE_KEY) {
    return {
      mode: 'execution',
      label: 'Execution Mode',
      can_analyze: true,
      can_trade: true
    };
  }
  if (process.env.OPENROUTER_API_KEY || process.env.ANTHROPIC_API_KEY) {
    return {
      mode: 'observer',
      label: 'Observer Mode',
      can_analyze: true,
      can_trade: false,
      llm: process.env.OPENROUTER_API_KEY ? 'openrouter' : 'anthropic'
    };
  }
  // Claude CLI users: no env key but claude binary is available
  // We detect this by checking if any real analysis runs exist
  try {
    const runs = getRecentRuns(1);
    if (runs.length > 0) {
      return {
        mode: 'observer',
        label: 'Observer Mode',
        can_analyze: true,
        can_trade: false,
        llm: 'claude-cli'
      };
    }
  } catch {}
  return {
    mode: 'demo',
    label: 'Demo Mode',
    can_analyze: false,
    can_trade: false
  };
}

app.use(express.json());
// Serve public dashboard as root — must be BEFORE static middleware
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index-public.html"));
});

app.use(express.static(path.join(__dirname, "public")));

// ── Helper ────────────────────────────────────────────────────────────
function toISO(ts) {
  if (!ts) return null;
  if (typeof ts !== "string") return ts;
  if (ts.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(ts)) return ts;
  return ts.replace(" ", "T") + "Z";
}

// ── Hyperliquid price (public endpoint, no key needed) ────────────────
async function getBTCPricePublic() {
  try {
    const axios = require("axios");
    const { data } = await axios.post("https://api.hyperliquid.xyz/info",
      { type: "allMids" }, { timeout: 5000 });
    return parseFloat(data?.BTC) || null;
  } catch {
    return null;
  }
}

// ── Simulated balance (Observer Mode, no HL key) ──────────────────────
function getObserverBalance() {
  return parseFloat(process.env.OBSERVER_BALANCE_USD) || 1000;
}

// ── Routes ────────────────────────────────────────────────────────────

// Health
app.get("/health", (req, res) => res.json({ ok: true, mode: "observer-public" }));

// Dashboard data
app.get("/api/dashboard", async (req, res) => {
  try {
    const trades = getRecentTrades(50);
    const totalPnl = getTotalPnl();
    const openTrade = getOpenTrade();
    const price = await getBTCPricePublic();
    const analyses = getRecentAnalyses(1);
    const lastAnalysis = analyses[0] ? JSON.parse(analyses[0].decision) : null;

    const closedTrades = trades.filter(t => t.status === "closed");
    const validTrades = closedTrades.filter(t => !t.is_bug);
    const winRate = validTrades.length > 0
      ? (validTrades.filter(t => t.pnl_usd > 0).length / validTrades.length * 100).toFixed(1)
      : 0;

    // Observer Mode: use simulated balance
    const observerMode = process.env.OBSERVER_MODE === "1";
    const balance = observerMode && !process.env.HL_PRIVATE_KEY
      ? { accountValue: getObserverBalance(), simulated: true }
      : null;

    res.json({
      trades: trades.map(t => ({ ...t, created_at: toISO(t.created_at), closed_at: toISO(t.closed_at) })),
      totalPnl, openTrade, price, winRate,
      balance, lastAnalysis, observerMode,
      system_mode: getSystemMode()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Analyses history
app.get("/api/analyses", (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const rows = getRecentAnalyses(limit);
    const analyses = rows.map(r => {
      let decision = null;
      try { decision = JSON.parse(r.decision); } catch {}
      return {
        id: r.id,
        created_at: toISO(r.created_at),
        executed: !!r.executed,
        direction: decision?.direction || null,
        confidence: decision?.confidence ?? null,
        market_regime: decision?.market_regime || null,
        entry_price: decision?.entry_price ?? null,
        stop_loss: decision?.stop_loss ?? null,
        take_profit_1: decision?.take_profit_1 ?? null,
        skip_reason: decision?.skip_reason || null,
        reasoning: decision?.reasoning || null
      };
    });
    res.json(analyses);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Trades
app.get("/api/trades", (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    res.json(getRecentTrades(limit).map(t => ({
      ...t, created_at: toISO(t.created_at), closed_at: toISO(t.closed_at)
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shadow variants
app.get("/api/shadow", (req, res) => {
  try { res.json(getShadowStats()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// LLM + cost stats
app.get("/api/costs", (req, res) => {
  try { res.json(getCostStats()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// Source reliability
app.get("/api/source-reliability", (req, res) => {
  try {
    const n = parseInt(req.query.last) || 30;
    res.json(getSourceReliability(n));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Predictions
app.get("/api/predictions", (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    res.json({
      predictions: getRecentPredictions(limit),
      accuracy_by_regime: getPredictionAccuracyByRegime()
    });
  } catch (err) {
    res.status(500).json({ error: err.message }); }
});

// Lessons
app.get("/api/lessons", (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 10, 50);
    res.json(getRecentLessons(limit));
  } catch (err) {
    res.status(500).json({ error: err.message }); }
});

// Run log
app.get("/api/runs", (req, res) => {
  try { res.json(getRecentRuns(20)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// BTC price (public Hyperliquid endpoint)
app.get("/api/price", async (req, res) => {
  const price = await getBTCPricePublic();
  res.json({ price, source: "hyperliquid-public" });
});

// ── Start ─────────────────────────────────────────────────────────────
app.listen(PORT, "127.0.0.1", () => {
  const mode = process.env.OBSERVER_MODE === "1" ? "Observer Mode" : "Live Mode";
  const balance = process.env.HL_PRIVATE_KEY ? "real wallet" : `simulated $${getObserverBalance()}`;
  console.log(`[WEB] Oracle Dashboard running on http://localhost:${PORT}`);
  console.log(`[WEB] Mode: ${mode} | Balance: ${balance}`);
  console.log(`[WEB] No auth required for local use.`);
});
