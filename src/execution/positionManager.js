/**
 * ORACLE V3 — PASSIVE POSITION EVALUATOR (refactor 2026-04-11)
 *
 * Plus de fermeture automatique. Plus d'early close. Plus de TP safety net.
 * Plus de max duration (24h/36h). Plus de closePosition().
 *
 * Ce module est maintenant un EVALUATEUR PASSIF :
 *   - Il retourne l'etat actuel de la position sans jamais ecrire sur l'exchange
 *   - Il enregistre le close en DB (via fills reels) quand HL a ferme (SL/TP ou manuel)
 *   - Il retourne HOLD quand position ouverte : l'agent decide s'il run une analyse
 *     ou non, mais jamais il ne ferme
 *
 * Didier gere manuellement via Rabby. Le bot observe, le bot rapporte.
 */

const { getOpenPosition, getBTCPrice, getRecentFills, getRealPnl } = require('./hyperliquid');
const { getOpenTrade, closeTrade } = require('../brain/memory');

async function evaluatePosition() {
  const dbTrade = getOpenTrade();
  const hlPosition = await getOpenPosition().catch(() => null);

  // Case 1: No trade in DB, no position on exchange → ready for new signal
  if (!dbTrade && !hlPosition) {
    return { action: 'NO_POSITION' };
  }

  // Case 2: DB says open, but Hyperliquid has no position → position was closed
  // (SL, TP, or manual close by Didier via Rabby)
  if (dbTrade && !hlPosition) {
    const currentPrice = await getBTCPrice().catch(() => dbTrade.entry_price);
    const isLong = dbTrade.direction === 'LONG';

    let closePrice = currentPrice;
    let reason = 'closed';
    let grossPnl, netPnl, totalFees = 0;

    // Get REAL P&L from Hyperliquid fills (source of truth)
    const fills = await getRecentFills().catch(() => []);
    const realPnl = getRealPnl(fills);

    if (realPnl) {
      closePrice = realPnl.closePrice;
      grossPnl = realPnl.closedPnl;
      totalFees = realPnl.totalFees;
      netPnl = realPnl.netPnl;
      console.log(`[POSITION] Real P&L from exchange: gross=$${grossPnl.toFixed(4)}, fees=$${totalFees.toFixed(4)}, net=$${netPnl.toFixed(4)}`);
    } else {
      // Fallback — no fills, estimated (no fees data)
      grossPnl = isLong
        ? (closePrice - dbTrade.entry_price) / dbTrade.entry_price * dbTrade.position_size_usd * dbTrade.leverage
        : (dbTrade.entry_price - closePrice) / dbTrade.entry_price * dbTrade.position_size_usd * dbTrade.leverage;
      netPnl = grossPnl;
      console.log(`[POSITION] Estimated P&L (no fills data): $${grossPnl.toFixed(4)}`);
    }

    // Determine reason from close price vs original SL/TP (best-effort label)
    if (dbTrade.stop_loss) {
      const slHit = isLong ? closePrice <= dbTrade.stop_loss : closePrice >= dbTrade.stop_loss;
      if (slHit) reason = 'stop_loss';
    }
    if (dbTrade.take_profit_1) {
      const tpHit = isLong ? closePrice >= dbTrade.take_profit_1 : closePrice <= dbTrade.take_profit_1;
      if (tpHit) reason = 'take_profit';
    }

    const pnlPct = dbTrade.position_size_usd ? (netPnl / dbTrade.position_size_usd) * 100 : 0;

    // ✅ Store NET P&L (not gross)
    closeTrade(dbTrade.id, closePrice, netPnl, pnlPct, totalFees, reason);

    return {
      action: 'CLOSED_BY_EXCHANGE',
      reason,
      trade: dbTrade,
      closePrice,
      pnlUsd: netPnl,
      pnlPct,
      totalFees
    };
  }

  // Case 3: Hyperliquid has position but DB doesn't → untracked (manual or orphan)
  if (!dbTrade && hlPosition) {
    console.log('[POSITION] Untracked position found on Hyperliquid — observer mode, no action');
    return { action: 'UNTRACKED_POSITION', position: hlPosition };
  }

  // Case 4: Both exist — HOLD forever (no auto-close)
  // SQLite CURRENT_TIMESTAMP is UTC but without 'Z' suffix — force UTC parsing
  const createdAtUTC = dbTrade.created_at.endsWith('Z') ? dbTrade.created_at : dbTrade.created_at + 'Z';
  const tradeAge = Date.now() - new Date(createdAtUTC).getTime();
  const pnlUsd = hlPosition.unrealized_pnl;
  const durationH = (tradeAge / 3600000).toFixed(1);

  console.log(`[POSITION] Trade open for ${durationH}h — holding (unrealized: $${pnlUsd.toFixed(2)}) — observer mode, no auto-close`);
  return {
    action: 'HOLD',
    trade: dbTrade,
    position: hlPosition,
    durationH,
    pnlUsd
  };
}

module.exports = { evaluatePosition };
