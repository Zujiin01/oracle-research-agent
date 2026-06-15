/**
 * ORACLE V3 — PASSIVE OBSERVER (refactor 2026-04-11)
 *
 * Plus de gestion active de position. Plus de trailing. Plus de stagnation kill.
 * Plus de placement d'ordres SL/TP d'urgence.
 *
 * Ce module est maintenant un OBSERVATEUR PUR :
 *   - Il ne ferme jamais une position
 *   - Il ne bouge jamais un SL/TP
 *   - Il ne place aucun ordre sur Hyperliquid
 *
 * Ce qu'il fait encore :
 *   1. Detecte quand une position DB est fermee sur HL (SL/TP touche ou close manuel)
 *      et enregistre le close en DB avec le NET P&L reel (fills-based).
 *   2. Detecte une position orpheline (HL ouvert, pas de trade DB) et log l'alerte.
 *      Il N'essaie PLUS de placer de SL/TP d'urgence.
 *   3. Log l'etat de la position a chaque tick (observateur passif).
 *
 * Didier gere manuellement via Rabby/Hyperliquid. Le bot regarde, le bot apprend.
 */

const { getOpenPosition, getBTCPrice, getRecentFills, getRealPnl } = require('./hyperliquid');
const { getOpenTrade, closeTrade, updateSourceAttributionOutcome, savePostTradeCritique, getDb } = require('../brain/memory');
const { sendAlert } = require('../notifications/telegram');
const { trackManualPosition } = require('./manualTradeTracker');

// ── Configuration ──────────────────────────────────────────────────

const CHECK_INTERVAL_MS = 1 * 60 * 1000; // 1 minute

// ── State ──────────────────────────────────────────────────────────

let intervalHandle = null;
let isRunning = false;

function getState() {
  const trade = getOpenTrade();
  return {
    running: isRunning && !!trade,
    phase: 'OBSERVER',
    interval: CHECK_INTERVAL_MS / 60000,
  };
}

// ── Main Check Function ────────────────────────────────────────────

async function checkAndUpdate() {
  try {
    const trade = getOpenTrade();

    // Case A: No trade in DB — check for orphan HL position and auto-track it.
    // Didier execute manuellement via Rabby → on cree le trade en DB a partir
    // des donnees live HL (direction, entry, size, lev, SL/TP) et on link a la
    // derniere prediction non-matchee si possible. AUCUN ordre n'est place.
    if (!trade) {
      try {
        const tracked = await trackManualPosition({ source: 'observer-loop' });
        if (tracked) {
          console.log(`[OBSERVER] Manual trade #${tracked.tradeId} now tracked in DB — will be observed next tick`);
        }
      } catch (orphanErr) {
        console.log(`[OBSERVER] Manual track failed: ${orphanErr.message}`);
      }
      return;
    }

    // Case B: Trade exists in DB — check if still live on HL
    const position = await getOpenPosition().catch(() => null);

    // Case B1: Trade in DB but no HL position → Didier (or SL/TP) a ferme
    if (!position) {
      console.log('[OBSERVER] No position on exchange — recording close in DB');

      // Get real P&L from Hyperliquid fills
      const fills = await getRecentFills().catch(() => []);
      const realPnl = getRealPnl(fills);
      const isLong = trade.direction === 'LONG';

      let closePrice, grossPnl, netPnl, totalFees = 0, reason = 'closed';

      if (realPnl) {
        closePrice = realPnl.closePrice;
        grossPnl = realPnl.closedPnl;
        totalFees = realPnl.totalFees;
        netPnl = realPnl.netPnl; // gross - fees
        console.log(`[OBSERVER] Real P&L from fills: close=$${closePrice}, gross=$${grossPnl.toFixed(4)}, fees=$${totalFees.toFixed(4)}, net=$${netPnl.toFixed(4)}`);
      } else {
        // Fallback — no fills data, use last known price (net = gross because fees unknown)
        closePrice = await getBTCPrice().catch(() => trade.entry_price);
        grossPnl = isLong
          ? (closePrice - trade.entry_price) / trade.entry_price * trade.position_size_usd * trade.leverage
          : (trade.entry_price - closePrice) / trade.entry_price * trade.position_size_usd * trade.leverage;
        netPnl = grossPnl; // no fees data available
        console.log(`[OBSERVER] Estimated P&L (no fills): close=$${closePrice}, gross=$${grossPnl.toFixed(4)}`);
      }

      // Determine close reason from price vs SL/TP
      // NOTE: with manual trailing via Rabby, SL/TP in DB may be stale. Label is best-effort.
      if (trade.stop_loss) {
        const slHit = isLong ? closePrice <= trade.stop_loss : closePrice >= trade.stop_loss;
        if (slHit) reason = 'stop_loss';
      }
      if (trade.take_profit_1) {
        const tpHit = isLong ? closePrice >= trade.take_profit_1 : closePrice <= trade.take_profit_1;
        if (tpHit) reason = 'take_profit';
      }
      // If neither SL nor TP hit, the trade was closed manually or via moved SL/TP → label stays 'closed'
      if (reason === 'closed') {
        console.log('[OBSERVER] Close reason = "closed" (ni SL ni TP original touche — probablement manuel ou SL/TP deplace)');
      }

      const pnlPct = trade.position_size_usd ? (netPnl / trade.position_size_usd) * 100 : 0;

      // ✅ STORE NET P&L (not gross) — this was the BUG fix 2026-04-11
      closeTrade(trade.id, closePrice, netPnl, pnlPct, totalFees, reason);
      console.log(`[OBSERVER] Trade #${trade.id} closed in DB — reason=${reason}, NET P&L=$${netPnl.toFixed(4)}, fees=$${totalFees.toFixed(4)}`);

      // Update source attributions on NET outcome (not gross)
      try {
        const outcome = netPnl > 0 ? 'win' : netPnl < 0 ? 'loss' : 'breakeven';
        updateSourceAttributionOutcome(trade.id, outcome);
        console.log(`[OBSERVER] Source attributions → ${outcome} (based on NET P&L)`);
      } catch (err) { console.log(`[OBSERVER] Source attr update failed: ${err.message}`); }

      // Notify Telegram
      const emoji = netPnl >= 0 ? '✅' : '❌';
      await sendAlert(`${emoji} TRADE #${trade.id} FERME (${reason})\nNET P&L: $${netPnl.toFixed(4)} (${pnlPct.toFixed(2)}%)\nGross: $${grossPnl.toFixed(4)} | Frais: $${totalFees.toFixed(4)}`).catch(() => {});

      // Post-trade critique + consolidated lessons
      try {
        const { generatePostTradeCritique, consolidateLessons } = require('../brain/analyst');
        const fullTrade = getDb().prepare('SELECT * FROM trades WHERE id = ?').get(trade.id) || trade;
        const critique = await generatePostTradeCritique(fullTrade, { pnlUsd: netPnl, pnlPct, closePrice, reason });
        if (critique) {
          savePostTradeCritique(trade.id, critique);
          console.log(`[OBSERVER] Critique saved for trade #${trade.id}: ${critique.lesson}`);
          await consolidateLessons(critique);
        }
      } catch (err) { console.log(`[OBSERVER] Critique failed: ${err.message}`); }

      console.log('[OBSERVER] Trade closed — waiting for next trade');
      return;
    }

    // Case B2: Trade in DB + position still open on HL → observe only
    const currentPrice = await getBTCPrice().catch(() => null);
    if (currentPrice) {
      const isLong = trade.direction === 'LONG';
      const priceDiff = isLong ? currentPrice - trade.entry_price : trade.entry_price - currentPrice;
      const unrealizedPct = (priceDiff / trade.entry_price) * 100;
      console.log(`[OBSERVER] Trade #${trade.id} ${trade.direction} live — entry=$${trade.entry_price}, now=$${currentPrice}, unrealized=${unrealizedPct.toFixed(3)}%`);
    }

  } catch (err) {
    console.log(`[OBSERVER] Error: ${err.message}`);
  }
}

// ── Start/Stop ─────────────────────────────────────────────────────

function startLoop() {
  if (isRunning) {
    console.log('[OBSERVER] Loop already running');
    return;
  }

  isRunning = true;
  console.log(`[OBSERVER] Passive observer loop started — checking every ${CHECK_INTERVAL_MS / 60000}min`);

  // First check after 30s (let bot settle on startup)
  setTimeout(async () => {
    if (!isRunning) return;
    await checkAndUpdate();
  }, 30000);

  // Then every minute
  intervalHandle = setInterval(async () => {
    if (!isRunning) return;
    await checkAndUpdate();
  }, CHECK_INTERVAL_MS);
}

function stopLoop() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
  isRunning = false;
  console.log('[OBSERVER] Loop stopped');
}

function resetState() {
  console.log('[OBSERVER] Reset called — no state to reset in observer mode');
}

// Kept for backwards compat with web/server.js and telegram.js
async function syncStateFromExchange() {
  // No-op in observer mode — kept as stub so callers don't break
  return;
}

module.exports = {
  startLoop,
  stopLoop,
  resetState,
  checkAndUpdate,
  getState,
  syncStateFromExchange,
};
