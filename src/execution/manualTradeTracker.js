/**
 * OBSERVER MODE — MANUAL TRADE TRACKER (2026-04-11)
 *
 * Didier executes trades manually via Rabby → Hyperliquid. The bot reads the
 * same HL account via API (read-only). When this module detects a position on
 * HL that has no matching DB trade ("orphan"), it auto-creates a trade record
 * from the live HL data and links it to the most recent unmatched prediction
 * (if any) so the learning loops still have full traceability.
 *
 * The bot NEVER places orders, NEVER cancels orders, NEVER modifies SL/TP.
 * This module only READS and WRITES to the local DB.
 */

const { getOpenPosition, getOpenOrders } = require('./hyperliquid');
const { getOpenTrade, saveTrade, findRecentUnmatchedPrediction } = require('../brain/memory');
const { sendAlert } = require('../notifications/telegram');

/**
 * Extract SL / TP trigger prices from HL open orders for BTC.
 * Returns { stopLoss, takeProfit } — either may be null if not set.
 */
function extractSlTpFromOrders(orders, direction) {
  if (!Array.isArray(orders) || orders.length === 0) {
    return { stopLoss: null, takeProfit: null };
  }
  const isLong = direction === 'LONG';
  let stopLoss = null;
  let takeProfit = null;

  for (const o of orders) {
    if (!o.isTrigger) continue;
    const trigger = parseFloat(o.triggerPx || o.triggerPrice || 0);
    if (!trigger) continue;
    const type = (o.orderType || '').toLowerCase();

    if (type.includes('stop')) {
      // SL closest to entry (best exit) when multiple present
      if (!stopLoss) stopLoss = trigger;
      else stopLoss = isLong ? Math.max(stopLoss, trigger) : Math.min(stopLoss, trigger);
    } else if (type.includes('take profit') || type.includes('profit')) {
      if (!takeProfit) takeProfit = trigger;
      else takeProfit = isLong ? Math.min(takeProfit, trigger) : Math.max(takeProfit, trigger);
    }
  }

  return { stopLoss, takeProfit };
}

/**
 * Detect an orphan HL position and auto-create a DB trade record.
 *
 * Returns:
 *   - null  → nothing to track (no orphan, or DB already has a matching trade)
 *   - { tradeId, trade, prediction } → created a new trade record
 *
 * Idempotent: once a DB trade exists, subsequent calls return null because
 * getOpenTrade() will match.
 */
async function trackManualPosition({ source = 'unknown' } = {}) {
  // 1. Check state
  const dbTrade = getOpenTrade();
  if (dbTrade) {
    // DB already has an open trade — nothing to do (not an orphan)
    return null;
  }

  const hlPos = await getOpenPosition().catch(err => {
    console.log(`[MANUAL-TRACK] getOpenPosition failed: ${err.message}`);
    return null;
  });
  if (!hlPos) {
    // No position on exchange — not an orphan
    return null;
  }

  console.log(`[MANUAL-TRACK] Orphan detected (${source}): ${hlPos.direction} ${hlPos.size_btc} BTC @ $${hlPos.entry_price} — auto-creating DB trade`);

  // 2. Fetch SL/TP from HL open orders (best-effort)
  let stopLoss = null;
  let takeProfit = null;
  try {
    const orders = await getOpenOrders();
    const extracted = extractSlTpFromOrders(orders, hlPos.direction);
    stopLoss = extracted.stopLoss;
    takeProfit = extracted.takeProfit;
    if (stopLoss || takeProfit) {
      console.log(`[MANUAL-TRACK] SL/TP from HL orders: SL=${stopLoss || 'none'}, TP=${takeProfit || 'none'}`);
    } else {
      console.log('[MANUAL-TRACK] No SL/TP trigger orders found on HL');
    }
  } catch (err) {
    console.log(`[MANUAL-TRACK] getOpenOrders failed: ${err.message}`);
  }

  // 3. Try to link to the most recent unmatched prediction (direction-matched, <= 6h)
  const prediction = findRecentUnmatchedPrediction(hlPos.direction, 6);
  if (prediction) {
    console.log(`[MANUAL-TRACK] Linked to prediction #${prediction.id} (${prediction.direction} target $${prediction.target_price} conf ${prediction.confidence}%)`);
  } else {
    console.log('[MANUAL-TRACK] No recent unmatched prediction found — trade will be untracked from signals');
  }

  // 4. Calculate position_size_usd (margin) from notional / leverage
  const leverage = hlPos.leverage || 3;
  const notional = hlPos.size_btc * hlPos.entry_price;
  const positionSizeUsd = leverage > 0 ? notional / leverage : notional;

  // 5. Build reasoning text with full provenance
  const reasoningParts = [
    `[MANUAL/OBSERVER] Auto-tracked from HL (${source})`,
    `size=${hlPos.size_btc} BTC, notional=$${notional.toFixed(2)}, margin=$${positionSizeUsd.toFixed(2)}, lev=x${leverage}`,
  ];
  if (prediction) {
    reasoningParts.push(`linked_prediction=#${prediction.id} dir=${prediction.direction} target=$${prediction.target_price} conf=${prediction.confidence}%`);
  } else {
    reasoningParts.push('no_matching_prediction');
  }
  if (stopLoss) reasoningParts.push(`sl_from_hl=$${stopLoss}`);
  if (takeProfit) reasoningParts.push(`tp_from_hl=$${takeProfit}`);

  // 6. Insert trade record
  const result = saveTrade({
    direction: hlPos.direction,
    leverage,
    entry_price: hlPos.entry_price,
    stop_loss: stopLoss,
    take_profit_1: takeProfit,
    take_profit_2: null,
    position_size_usd: positionSizeUsd,
    confidence: prediction ? prediction.confidence : null,
    reasoning: reasoningParts.join(' | '),
    prediction_id: prediction ? prediction.id : null,
    manual_entry: 1,
  });

  const tradeId = result.lastInsertRowid;
  console.log(`[MANUAL-TRACK] Trade #${tradeId} created in DB (manual_entry=1)`);

  // 7. Notify Telegram
  try {
    const lines = [
      `[OBSERVER] Trade manuel detecte et suivi — #${tradeId}`,
      `${hlPos.direction} ${hlPos.size_btc} BTC @ $${hlPos.entry_price} x${leverage}`,
      `Margin: $${positionSizeUsd.toFixed(2)} (notional $${notional.toFixed(2)})`,
    ];
    if (stopLoss) lines.push(`SL: $${stopLoss}`);
    if (takeProfit) lines.push(`TP: $${takeProfit}`);
    if (prediction) {
      lines.push(`Lie a prediction #${prediction.id} (${prediction.confidence}%)`);
    } else {
      lines.push('Aucune prediction recente correspondante.');
    }
    await sendAlert(lines.join('\n'));
  } catch (err) {
    console.log(`[MANUAL-TRACK] Telegram alert failed: ${err.message}`);
  }

  return {
    tradeId,
    trade: {
      direction: hlPos.direction,
      entry_price: hlPos.entry_price,
      size_btc: hlPos.size_btc,
      leverage,
      stop_loss: stopLoss,
      take_profit_1: takeProfit,
      position_size_usd: positionSizeUsd,
    },
    prediction,
  };
}

module.exports = { trackManualPosition, extractSlTpFromOrders };
