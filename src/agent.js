require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const fs = require('fs');
const path = require('path');
const { gatherAllData } = require('./data/index');
const { analyzeMarket, generatePostTradeCritique, consolidateLessons, generateDailyBias, loadDailyBias } = require('./brain/analyst');
const { saveTrade, saveAnalysis, getTotalPnl, getTodayPnl, getRecentTrades, getEdgeDecay, computeDeltasVsPrevious,
  savePrediction, resolveDuePredictions, recordSourceAttribution,
  savePostTradeCritique, updateSourceAttributionOutcome, getDb,
  savePredatorDecision, openPaperTrade } = require('./brain/memory');
const { evaluatePredator, STATES: PREDATOR_STATES } = require('./brain/predator');
const { recordTradeOutcome, getMarketCtxFromAnalysisRow, findNearestAnalysisForTrade } = require('./brain/historicalMemory');
const saveTradePattern = async () => {}  // ops-memory disabled in public build;
const { validateTrade } = require('./execution/riskManager');
const { getUserBalance, openPosition, setStopLoss, setTakeProfit, closePosition, disconnect, verifyTriggerOrder, transferSpotToPerps, getSpotUsdcBalance } = require('./execution/hyperliquid');
const { evaluatePosition } = require('./execution/positionManager');
const { startLoop: restartTrailingLoop } = require('./execution/trailingManager');
const { evaluateShadowVariants, saveShadowDecisions, resolveShadowDecisions } = require('./shadow/shadowTrader');
const { saveSkipState, loadSkipState, clearSkipState, recordLlmCall, canCallLlm, checkRetryConditions,
  recordLlmFailure, resetLlmFailures, getConsecutiveLlmFailures } = require('./execution/retryState');
const { sendSignal, sendAlert, sendError, sendCloseNotification, sendRetryNotification, sendRunNotification, sendCritique, sendSqueezeAlert, sendPrediction, sendMacroAlert } = require('./notifications/telegram');
const { recordRun } = require('./execution/runLog');

const LOCK_FILE = path.join(__dirname, '..', '.agent.lock');

// ── V7.1 + Hybrid Macro Mode — Meta-layer pre-LLM ──
// Skip conditions:
// 1. Prix completement plat (< 0.1% depuis 4h ET ATR faible)
// 2. Macro window PRE_EVENT_FREEZE ou DEAD_ZONE (hybrid: skip avant publication + wick violent)
// 3. News cooldown 45min (pour les events non-mapp\u00e9s \u00e0 un setup Oracle)
//
// NOTE: POST_EVENT_TRADE n'est PAS un skip \u2014 au contraire, c'est un mode sp\u00e9cial
// qui force le setup_type (CPIUSD, etc.) et passe l'event au contexte Sonnet.
function shouldAnalyzeMarket(marketData) {
  // 1. Prix quasi inchange depuis le dernier run (< 0.1%) — marche completement plat
  try {
    const deltas = computeDeltasVsPrevious(marketData);
    const pd = deltas?.indicators?.price_btc;
    if (pd?.current && pd?.previous) {
      const pctChange = Math.abs((pd.current - pd.previous) / pd.previous) * 100;
      if (pctChange < 0.1) {
        // V7.1: Also check ATR < 40% to confirm truly flat (both conditions required)
        const atrCur = marketData?.price?.atr?.current;
        const atr7d = marketData?.price?.atr?.avg7d;
        const atrFlat = atrCur && atr7d && atr7d > 0 && atrCur < atr7d * 0.4;
        if (atrFlat) {
          return { skip: true, reason: `Marche completement plat (prix ${pctChange.toFixed(3)}% < 0.1% ET ATR $${Math.round(atrCur)} < 40% moy 7j $${Math.round(atr7d)})` };
        }
      }
    }
  } catch {}

  // 2. Hybrid Macro Window — skip pre-event freeze + dead zone
  const window = marketData?.macro?.window;
  if (window?.state === 'PRE_EVENT_FREEZE') {
    return {
      skip: true,
      reason: `Macro event imminent (${window.event?.title} ${window.event?.country}) dans ${window.minutesUntil}min \u2014 pre-event freeze`
    };
  }
  if (window?.state === 'DEAD_ZONE') {
    return {
      skip: true,
      reason: `Macro event ${window.event?.title} vient de publier (il y a ${window.minutesAgo}min) \u2014 dead zone (wick violent)`
    };
  }
  // POST_EVENT_TRADE \u2192 ne skip PAS, on passe au LLM avec le setup forc\u00e9

  // 3. Fallback: News cooldown 45min pour events non-mapp\u00e9s (ex: CPI UK, OPEC)
  //    Skip uniquement si on n'est PAS dans un POST_EVENT_TRADE mapp\u00e9
  const cooldown = marketData?.macro?.news_cooldown;
  if (cooldown && cooldown.active && cooldown.remainingMinutes > 0 && window?.state !== 'POST_EVENT_TRADE') {
    return { skip: true, reason: `Cooldown post-news (${cooldown.event}, il y a ${cooldown.minutesAgo}min) \u2014 reprend dans ${cooldown.remainingMinutes}min` };
  }

  return { skip: false };
}

function acquireLock() {
  if (fs.existsSync(LOCK_FILE)) {
    const lockData = fs.readFileSync(LOCK_FILE, 'utf8');
    const lockTime = parseInt(lockData) || 0;
    const age = Date.now() - lockTime;
    // Stale lock (> 10 minutes) — remove and continue
    if (age > 10 * 60 * 1000) {
      console.log(`[LOCK] Stale lock detected (${(age / 60000).toFixed(1)}min old) — removing`);
      fs.unlinkSync(LOCK_FILE);
    } else {
      return false;
    }
  }
  fs.writeFileSync(LOCK_FILE, String(Date.now()));
  return true;
}

function releaseLock() {
  try { fs.unlinkSync(LOCK_FILE); } catch {}
}

// V6: After a trade closes, update source outcomes and generate LLM critique
async function handleClosedTrade(posResult) {
  try {
    const tradeId = posResult?.trade?.id;
    const pnlUsd = posResult?.pnlUsd;
    if (!tradeId) return;

    // 1. Update source attribution outcomes (Item 3 prep)
    try {
      const outcome = pnlUsd > 0 ? 'win' : pnlUsd < 0 ? 'loss' : 'breakeven';
      updateSourceAttributionOutcome(tradeId, outcome);
      console.log(`[SOURCE-ATTR] Trade #${tradeId} marked as ${outcome}`);
    } catch (err) { console.log(`[SOURCE-ATTR] Update failed: ${err.message}`); }

    // 2. Re-read full trade row from DB (has close_price, pnl, sources_prioritized, etc.)
    let fullTrade = posResult.trade;
    try {
      const row = getDb().prepare('SELECT * FROM trades WHERE id = ?').get(tradeId);
      if (row) fullTrade = row;
    } catch {}

    // 2bis. Phase 2 — Historical context (mémoire embeddings)
    // Enregistre le trade dans historical_context avec le contexte de marché
    // de l'analyse la plus proche. Sert à findSimilarContext() pour les futurs cycles.
    try {
      const analysisRow = findNearestAnalysisForTrade(fullTrade);
      const marketCtx = getMarketCtxFromAnalysisRow(analysisRow);
      await recordTradeOutcome(fullTrade, marketCtx);
      console.log(`[HISTORICAL] Trade #${tradeId} enregistré dans historical_context`);
    } catch (err) {
      console.log(`[HISTORICAL] recordTradeOutcome failed: ${err.message}`);
    }

    // 2ter. TKT-1416 — ops-memory pattern save
    try {
      await saveTradePattern(fullTrade);
    } catch (err) { console.log(`[OPS-MEMORY] saveTradePattern failed: ${err.message}`); }

    // 3. Generate self-critique via LLM
    const critique = await generatePostTradeCritique(fullTrade, {
      pnlUsd: posResult.pnlUsd,
      pnlPct: posResult.pnlPct,
      closePrice: posResult.closePrice,
      reason: posResult.reason
    });
    if (critique) {
      savePostTradeCritique(tradeId, critique);
      console.log(`[CRITIQUE] Saved for trade #${tradeId}`);
      try { await sendCritique(tradeId, critique); } catch (err) { console.log(`[TELEGRAM] Critique send failed: ${err.message}`); }
      await consolidateLessons(critique);
    }
  } catch (err) {
    console.log(`[CRITIQUE] handleClosedTrade failed: ${err.message}`);
  }
}

async function runAgent() {
  const isRetry = process.argv.includes('--retry');
  const startTime = Date.now();
  const runType = isRetry ? 'retry' : 'main';
  let runResult = { type: runType, result: 'ERROR', detail: 'Run did not complete' };

  console.log(`\n${'='.repeat(60)}`);
  console.log(`[AGENT] ${isRetry ? 'RETRY' : 'Run'} started at ${new Date().toISOString()}`);
  console.log(`${'='.repeat(60)}\n`);

  // Lockfile — prevent double runs
  if (!acquireLock()) {
    console.log('[AGENT] Another instance is already running — exiting');
    try { await sendAlert('Run deja en cours — execution annulee'); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
    recordRun({ type: runType, result: 'LOCK_BUSY', detail: 'Un autre run est deja en cours', durationMs: Date.now() - startTime });
    return;
  }

  try {
    // ── Retry gate: check conditions before proceeding ──────────
    if (isRetry) {
      // If position is open → cancel retry
      const posCheck = await evaluatePosition().catch(() => ({ action: 'NO_POSITION' }));
      if (posCheck.action === 'HOLD' || posCheck.action === 'UNTRACKED_POSITION') {
        const detail = 'Position ouverte — retry annule';
        console.log(`[RETRY] ${detail}`);
        runResult = { type: runType, result: 'RETRY_CANCELLED', detail };
        try { await sendRunNotification(runResult); } catch (err) { console.log(`[TELEGRAM] Run notif failed: ${err.message}`); }
        return;
      }

      // Check retry conditions
      const skipState = loadSkipState();
      const retryCheck = await checkRetryConditions(skipState);
      if (!retryCheck.shouldRetry) {
        const detail = `Conditions non remplies (${retryCheck.reason})`;
        console.log(`[RETRY] ${detail} — retry annule`);
        runResult = {
          type: runType, result: 'RETRY_CANCELLED', detail,
          conditionsChecked: ['confidence>=60%', 'ATR eleve', 'delta divergence', 'prix bouge >0.8%'],
          conditionsMet: []
        };
        try { await sendRunNotification(runResult); } catch (err) { console.log(`[TELEGRAM] Run notif failed: ${err.message}`); }
        return;
      }

      console.log(`[RETRY] Conditions remplies: ${retryCheck.reasons.join(' | ')}`);
      try { await sendRetryNotification(retryCheck.reasons); } catch (err) { console.log(`[TELEGRAM] Retry notif failed: ${err.message}`); }
      clearSkipState();
      runResult.conditionsMet = retryCheck.reasons;
    }
    // ── V8: Circuit breaker — 3 SL consécutifs dans la journée = arrêt ──
    {
      const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
      const recentClosed = getRecentTrades(20).filter(t => t.status === 'closed' && !t.is_bug);
      const todayTrades = recentClosed.filter(t => {
        const ts = t.closed_at || t.created_at;
        if (!ts) return false;
        const d = new Date(ts.endsWith('Z') ? ts : ts + 'Z');
        return d.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }) === todayStr;
      });

      // Count consecutive SLs from the most recent trade backwards
      let consecutiveSL = 0;
      for (const t of todayTrades) {
        if (t.close_reason === 'stop_loss') consecutiveSL++;
        else break;
      }

      if (consecutiveSL >= 3 && process.env.OBSERVER_MODE !== '1') {
        console.log(`[CIRCUIT-BREAKER] ${consecutiveSL} SL consecutifs aujourd'hui — arret jusqu'a demain`);
        runResult = { type: runType, result: 'KILL_SWITCH', detail: `${consecutiveSL} SL consecutifs. Arret jusqu'a demain.` };
        try { await sendAlert(`🛑 CIRCUIT BREAKER — ${consecutiveSL} SL consecutifs aujourd'hui.\nOracle s'arrete jusqu'a demain.`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
        return;
      }
      if (consecutiveSL >= 3 && process.env.OBSERVER_MODE === '1') {
        console.log(`[CIRCUIT-BREAKER] ${consecutiveSL} SL consecutifs — bypasse en OBSERVER_MODE (paper trading)`);
      }
      console.log(`[CIRCUIT-BREAKER] ${consecutiveSL} SL consecutifs aujourd'hui (max 3)`);
    }

    // ── V7: Daily loss limit — $5 max per day ──────────────────────
    const DAILY_LOSS_LIMIT_USD = 5.00;
    const todayPnl = getTodayPnl();
    if (todayPnl <= -DAILY_LOSS_LIMIT_USD) {
      console.log(`[DAILY-LIMIT] Limite perte journaliere atteinte: $${todayPnl.toFixed(2)} (max: -$${DAILY_LOSS_LIMIT_USD})`);
      runResult = { type: runType, result: 'DAILY_LIMIT', detail: `Limite perte journaliere: $${todayPnl.toFixed(2)}` };
      try { await sendAlert(`🛑 Limite perte journaliere atteinte (-$${Math.abs(todayPnl).toFixed(2)}).\nBot en pause jusqu'a demain.\nP&L du jour: $${todayPnl.toFixed(2)}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
      return;
    }
    if (todayPnl < 0) {
      console.log(`[DAILY-LIMIT] P&L du jour: $${todayPnl.toFixed(2)} (limite: -$${DAILY_LOSS_LIMIT_USD})`);
    }

    // ── Phase 1: Evaluate existing position ──────────────────────
    console.log('[POSITION] Evaluating existing position...');
    const posResult = await evaluatePosition();
    console.log(`[POSITION] Result: ${posResult.action}`);

    switch (posResult.action) {
      case 'CLOSED_BY_EXCHANGE':
        console.log(`[POSITION] Position closed by exchange (${posResult.reason}) — P&L: $${posResult.pnlUsd.toFixed(2)}`);
        try { await sendCloseNotification(posResult); } catch (err) { console.log(`[TELEGRAM] Close notification failed: ${err.message}`); }
        await handleClosedTrade(posResult);
        // Fall through to analysis
        break;

      case 'CLOSED_MAX_DURATION':
        console.log(`[POSITION] Position closed (max duration ${posResult.durationH}h) — P&L: $${posResult.pnlUsd.toFixed(2)}`);
        try { await sendCloseNotification(posResult); } catch (err) { console.log(`[TELEGRAM] Close notification failed: ${err.message}`); }
        await handleClosedTrade(posResult);
        // Fall through to analysis
        break;

      case 'CLOSED_EARLY_LOSING':
        console.log(`[POSITION] Losing position closed early at ${posResult.durationH}h — P&L: $${posResult.pnlUsd.toFixed(2)}`);
        try { await sendCloseNotification(posResult); } catch (err) { console.log(`[TELEGRAM] Close notification failed: ${err.message}`); }
        await handleClosedTrade(posResult);
        // Fall through to analysis
        break;

      case 'CLOSED_TP_SAFETY':
        console.log(`[POSITION] TP safety net triggered — P&L: $${posResult.pnlUsd.toFixed(2)}`);
        try { await sendCloseNotification(posResult); } catch (err) { console.log(`[TELEGRAM] Close notification failed: ${err.message}`); }
        await handleClosedTrade(posResult);
        // Fall through to analysis
        break;

      case 'HOLD':
        console.log(`[POSITION] Holding position (${posResult.trade.direction} x${posResult.trade.leverage}, ${posResult.durationH}h)`);
        runResult = { type: runType, result: 'HOLD', detail: `${posResult.trade.direction} x${posResult.trade.leverage} depuis ${posResult.durationH}h (P&L: $${posResult.position.unrealized_pnl.toFixed(2)})` };
        try { await sendAlert(`Position en cours : ${posResult.trade.direction} x${posResult.trade.leverage} depuis ${posResult.durationH}h. P&L: $${posResult.position.unrealized_pnl.toFixed(2)}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
        return; // Don't analyze, don't open new trade

      case 'UNTRACKED_POSITION':
        console.log('[POSITION] Untracked position on Hyperliquid — skipping to avoid interference');
        runResult = { type: runType, result: 'UNTRACKED', detail: 'Position non trackee sur Hyperliquid — skip' };
        try { await sendRunNotification(runResult); } catch (err) { console.log(`[TELEGRAM] Run notif failed: ${err.message}`); }
        return;

      case 'NO_POSITION':
        console.log('[POSITION] No position — proceeding to analysis');
        break;
    }

    // ── Phase 2: Gather data and analyze ─────────────────────────
    console.log('[DATA] Gathering market data...');
    const marketData = await gatherAllData();
    console.log(`[DATA] Done in ${marketData.fetch_time_ms}ms`);
    console.log(`[DATA] BTC Price: $${marketData.price?.price || 'N/A'}`);
    console.log(`[DATA] Structure: ${marketData.price?.structure || 'N/A'}`);
    console.log(`[DATA] Fear & Greed: ${marketData.sentiment?.fearGreed?.value || 'N/A'}`);
    console.log(`[DATA] Funding Rate: ${marketData.onchain?.fundingRate || 'N/A'}`);
    console.log(`[DATA] Macro Event Today: ${marketData.macro?.macro_event_today || false}`);
    console.log(`[DATA] High Impact News: ${marketData.news?.high_impact_news || false}`);
    // Hybrid macro window state
    const macroWin = marketData.macro?.window;
    if (macroWin && macroWin.state !== 'NORMAL') {
      const tInfo = macroWin.minutesUntil !== null
        ? `in ${macroWin.minutesUntil}min`
        : `${macroWin.minutesAgo}min ago`;
      console.log(`[MACRO] Window: ${macroWin.state} \u2014 ${macroWin.event?.title} (${macroWin.event?.country}) ${tInfo} \u2014 setup: ${macroWin.setupType || 'none'}`);
    }

    // ── V7: Re-entry detection — if last trade was SL'd and market resumed ──
    const lastTrades = getRecentTrades(5).filter(t => t.status === 'closed' && !t.is_bug).slice(0, 1);
    if (lastTrades.length > 0) {
      const lastTrade = lastTrades[0];
      const rawTs = lastTrade.created_at;
      const closedAt = new Date(rawTs.endsWith('Z') ? rawTs : rawTs + 'Z').getTime();
      const hoursSinceClosed = (Date.now() - closedAt) / 3600000;

      if (lastTrade.close_reason === 'stop_loss' && hoursSinceClosed <= 4) {
        const currentPrice = marketData.price?.price;
        if (currentPrice) {
          const isLong = lastTrade.direction === 'LONG';
          const priceResumed = isLong
            ? currentPrice > lastTrade.entry_price
            : currentPrice < lastTrade.entry_price;

          if (priceResumed) {
            console.log(`[REENTRY] Market resumed ${lastTrade.direction} direction after SL (${hoursSinceClosed.toFixed(1)}h ago) — boosting context`);
            marketData.reentry_signal = {
              active: true,
              direction: lastTrade.direction,
              original_entry: lastTrade.entry_price,
              original_sl: lastTrade.stop_loss,
              hours_since_sl: parseFloat(hoursSinceClosed.toFixed(1)),
              confidence_boost: 5
            };
          }
        }
      }
    }

    // ── V7: Daily Bias — generate once per day, inject into marketData ──
    let dailyBias = loadDailyBias();
    if (!dailyBias) {
      console.log('[DAILY-BIAS] No bias for today — generating...');
      dailyBias = await generateDailyBias(marketData);
      if (dailyBias) {
        try { await sendAlert(`🧭 DAILY BIAS — ${dailyBias.direction}\nConfiance: ${dailyBias.confidence}%\n${dailyBias.reasoning}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
      }
    } else {
      console.log(`[DAILY-BIAS] Using existing: ${dailyBias.direction} (${dailyBias.confidence}%)`);
    }
    if (dailyBias) {
      marketData.daily_bias = dailyBias;
    }

    // Staleness check — if 2+ critical sources failed, auto-SKIP
    if (marketData._staleCount >= 2) {
      const msg = `Auto-SKIP: ${marketData._staleCount} sources en erreur (${marketData._staleSources.join(', ')}). Donnees insuffisantes.`;
      console.log(`[DATA] ${msg}`);
      runResult = { type: runType, result: 'DATA_STALE', detail: msg };
      try { await sendAlert(msg); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
      return;
    }

    // Get Hyperliquid balance (or use simulated balance in Observer Mode)
    let balanceUsd;
    const observerMode = process.env.OBSERVER_MODE === '1';
    if (observerMode && !process.env.HL_PRIVATE_KEY) {
      balanceUsd = parseFloat(process.env.OBSERVER_BALANCE_USD) || 1000;
      console.log(`\n[WALLET] Observer Mode: using simulated balance $${balanceUsd.toFixed(2)} (no exchange credentials loaded)`);
    } else {
      try {
        const bal = await getUserBalance();
        balanceUsd = bal.accountValue;
        console.log(`\n[WALLET] Hyperliquid Balance: $${balanceUsd.toFixed(2)}`);
      } catch (err) {
        console.log(`[WALLET] Could not fetch balance: ${err.message}`);
        balanceUsd = 0;
      }

      if (balanceUsd < 1 && !observerMode) {
        console.log('[AGENT] Insufficient balance — skipping');
        runResult = { type: runType, result: 'NO_BALANCE', detail: `Balance Hyperliquid insuffisante ($${balanceUsd.toFixed(2)})` };
        try { await sendAlert('Balance Hyperliquid insuffisante. Deposer du USDC pour activer le trading.'); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
        return;
      }
    }

    // ── V6: Resolve due predictions from previous runs ──
    try {
      const resolvedPreds = resolveDuePredictions(marketData.price?.price);
      if (resolvedPreds.length > 0) {
        console.log(`[PREDICT] Resolved ${resolvedPreds.length} prediction(s):`);
        for (const r of resolvedPreds) {
          console.log(`  [#${r.id}] ${r.direction} target=$${r.target}: dir=${r.direction_correct ? 'OK' : 'KO'}, target=${r.target_hit ? 'HIT' : 'MISS'}, score=${r.accuracy_score}`);
        }
      }
    } catch (err) { console.log(`[PREDICT] Resolve failed: ${err.message}`); }

    // ── V6 Item 11: Squeeze alert (informatif) ──
    try {
      const squeeze = marketData.price?.volatility_squeeze;
      if (squeeze?.detected && (squeeze.intensity === 'EXTREME' || squeeze.intensity === 'STRONG')) {
        await sendSqueezeAlert(squeeze);
      }
    } catch (err) { console.log(`[TELEGRAM] Squeeze alert failed: ${err.message}`); }

    // ── V7: Spoofing detection alert ──
    try {
      const spoofing = marketData.spoofing;
      if (spoofing?.detected && spoofing.walls?.length > 0) {
        const wallsList = spoofing.walls.map(w => `  ${w.side} $${w.price} ($${w.size_usd?.toLocaleString() || '?'})`).join('\n');
        await sendAlert(`🎭 SPOOFING DETECTE\n${spoofing.reason}\n\nMurs fantomes:\n${wallsList}\n\n⚠️ Prudence — manipulation possible`);
        console.log(`[SPOOFING] Alert sent: ${spoofing.reason}`);
      }
    } catch (err) { console.log(`[TELEGRAM] Spoofing alert failed: ${err.message}`); }

    // ── V6 Item 10: Resolve pending shadow decisions ──
    try {
      const resolvedShadows = resolveShadowDecisions(marketData.price?.price);
      if (resolvedShadows.length > 0) {
        console.log(`[SHADOW] Resolved ${resolvedShadows.length} shadow decision(s):`);
        for (const s of resolvedShadows) console.log(`  [#${s.id}] ${s.variant} ${s.action} ${s.closeReason}: ${s.pnlPct}%`);
      }
    } catch (err) { console.log(`[SHADOW] Resolve failed: ${err.message}`); }

    // ── V7.1: Meta-layer pre-LLM — directional mode, skip seulement si macro/flat/cooldown ──
    const metaSkip = shouldAnalyzeMarket(marketData);

    // V7.1: Force LLM call if no position and no valid skip reason
    const currentPosition = posResult?.action === 'HOLD' || posResult?.action === 'UNTRACKED_POSITION';
    const mustChooseDirection = !currentPosition && !metaSkip.skip;
    if (mustChooseDirection) {
      metaSkip.skip = false; // force l'appel LLM — le bot DOIT choisir une direction
      console.log('[V7.1] DIRECTIONAL MODE — LLM call forced (must choose LONG or SHORT)');
    }

    if (metaSkip.skip) {
      console.log(`[META] Auto-SKIP (no LLM call): ${metaSkip.reason}`);
      const autoDecision = {
        action: 'SKIP', direction: 'SKIP', confidence: 0,
        skip_reason: `[META] ${metaSkip.reason}`,
        reasoning: `[META] ${metaSkip.reason}`,
        market_regime: null, setup_quality_score: null,
        entry_price: 0, stop_loss: 0, take_profit_1: 0,
        leverage: 0, position_size_pct: 0, rr_ratio: 0
      };
      saveAnalysis(marketData, autoDecision, false);
      runResult = { type: runType, result: 'META_SKIP', detail: metaSkip.reason, price: marketData.price?.price };
      if (!isRetry) {
        const priceData = marketData.price || {};
        saveSkipState({
          price: priceData.price || 0,
          atr_current: priceData.atr?.current || 0,
          atr_7d_avg: priceData.atr?.avg7d || 0,
          confidence: 0,
          volume_delta_divergence: false,
          reasoning: `[META] ${metaSkip.reason}`
        });
      }
      try { await sendAlert(`⚡ Meta-SKIP (sans LLM): ${metaSkip.reason}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
      return;
    }

    // ── PREDATOR ENGINE V3 — Rule-based gatekeeper (4 etats) ──
    // Remplace l'ancien V10 Gatekeeper. Decide si Sonnet doit etre appele
    // et avec quel biais directionnel base sur 4 triggers + 5 disqualifiers.
    //   NO_CONTEXT / NO_EDGE → pas d'appel Sonnet, return immediat
    //   ANALYSE_ONLY → Sonnet appele mais trade execute = false (analyse seule)
    //   TRADE        → flow normal Sonnet + execution
    const predatorResult = evaluatePredator(marketData, balanceUsd);
    console.log(`[PREDATOR] ${predatorResult.reasonText}`);

    const isMacroEventWindow = marketData.macro?.window?.state === 'POST_EVENT_TRADE';
    if (isMacroEventWindow) {
      try { await sendMacroAlert(marketData.macro.window); } catch (err) { console.log(`[TELEGRAM] Macro alert failed: ${err.message}`); }
    }

    if (predatorResult.state === PREDATOR_STATES.NO_CONTEXT || predatorResult.state === PREDATOR_STATES.NO_EDGE) {
      const tag = predatorResult.state;
      console.log(`[PREDATOR] ${tag} — Sonnet non appele`);
      const predatorDecision = {
        action: 'SKIP', direction: 'SKIP', confidence: 0,
        skip_reason: `[PREDATOR ${tag}] ${predatorResult.reasonText}`,
        reasoning: `[PREDATOR ${tag}] ${predatorResult.reasonText}`,
        entry_price: 0, stop_loss: 0, take_profit_1: 0,
        leverage: 0, position_size_pct: 0, rr_ratio: 0,
        market_regime: null, setup_quality_score: null,
        predator: {
          state: predatorResult.state,
          score: predatorResult.score,
          direction_bias: predatorResult.directionBias,
          triggers: predatorResult.triggers,
          disqualifiers: predatorResult.disqualifiers
        }
      };
      try {
        saveAnalysis(marketData, predatorDecision, false, { model: 'predator', usage: { prompt_tokens: 0, completion_tokens: 0 } });
      } catch (e) {}
      try {
        savePredatorDecision(predatorResult, { sonnetCalled: false });
      } catch (e) { console.log(`[PREDATOR] DB save failed: ${e.message}`); }
      runResult = { type: runType, result: `PREDATOR_${tag}`, detail: predatorResult.reasonText };
      try { await sendAlert(`🦅 PREDATOR ${tag}\n${predatorResult.reasonText}`); } catch (err) {}
      return;
    }

    // ANALYSE_ONLY ou TRADE → Sonnet sera appele. La decision finale d'execution
    // est encore controlee par predatorResult.state plus bas.
    console.log(`[PREDATOR] ${predatorResult.state} — Sonnet va etre appele (bias=${predatorResult.directionBias})`);

    // V6 Item 8: Circuit breaker — 2+ consecutive LLM failures -> auto-SKIP sans appeler le LLM
    const consecFailures = getConsecutiveLlmFailures();
    if (consecFailures >= 2) {
      const msg = `Circuit breaker actif: ${consecFailures} echecs LLM consecutifs — auto-SKIP sans consommer de slot`;
      console.log(`[BRAIN] ${msg}`);
      const fallbackDecision = {
        action: 'SKIP', direction: 'SKIP', confidence: 0,
        skip_reason: `[FALLBACK] ${msg}`,
        reasoning: `[FALLBACK] ${msg}`,
        entry_price: 0, stop_loss: 0, take_profit_1: 0,
        leverage: 0, position_size_pct: 0, rr_ratio: 0,
        market_regime: null, setup_quality_score: null
      };
      saveAnalysis(marketData, fallbackDecision, false);
      runResult = { type: runType, result: 'LLM_FALLBACK_SKIP', detail: msg, price: marketData.price?.price };
      try { await sendAlert(`🔴 LLM indisponible (${consecFailures} echecs consecutifs) — auto-SKIP.`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
      return;
    }

    // Ask the LLM for analysis (with Predator bias injected)
    console.log('\n[BRAIN] Analyzing with LLM...');
    recordLlmCall();
    let decision, model, usage;
    try {
      ({ decision, model, usage } = await analyzeMarket(marketData, balanceUsd, { predator: predatorResult }));
      resetLlmFailures(); // Success resets the circuit breaker
    } catch (llmErr) {
      const failCount = recordLlmFailure(llmErr.message);
      console.error(`[BRAIN] LLM call failed (${failCount} consecutive): ${llmErr.message}`);
      if (failCount >= 2) {
        try { await sendAlert(`🔴 LLM indisponible: ${failCount} echecs consecutifs. Circuit breaker actif. Dernier: ${llmErr.message.slice(0, 100)}`); } catch {}
      }
      runResult = { type: runType, result: 'LLM_FAILED', detail: `Echec ${failCount}: ${llmErr.message}` };
      throw llmErr;
    }
    console.log(`[BRAIN] Model: ${model}`);
    console.log(`[BRAIN] Tokens: ${usage?.total_tokens || '?'}`);
    console.log(`[BRAIN] Decision: ${decision.direction} | Confidence: ${decision.confidence}%`);
    if (decision.direction !== 'SKIP') {
      console.log(`[BRAIN] Entry: $${decision.entry_price} | SL: $${decision.stop_loss} | TP1: $${decision.take_profit_1} | Leverage: ${decision.leverage}x`);
    }
    console.log(`[BRAIN] Reasoning: ${decision.reasoning}`);

    // Validate through risk manager
    const validation = validateTrade(decision, balanceUsd, marketData);
    const finalDecision = validation.adjusted;

    if (validation.errors.length) {
      console.log(`\n[RISK] Adjustments: ${validation.errors.join(', ')}`);
    }

    // PREDATOR ENGINE V3 — ORACLE V3 quantique : PREDATOR n'est plus un gate.
    // Le PREDATOR state est conserve comme metadata informationnelle pour audit
    // et apprentissage, mais NE bloque plus l'execution. Per quantum philosophy :
    // si Sonnet retourne une branche dominante (LONG/SHORT) et qu'aucun SKIP
    // mecanique ne s'applique (position ouverte / macro <2h / drift >0.2%, geres
    // en amont), on execute. La taille de position est fixe au minimum donc le
    // risque par trade est borne. Le PREDATOR state reste expose dans
    // finalDecision.predator pour le dashboard et la table predator_decisions.
    if (predatorResult.state === PREDATOR_STATES.ANALYSE_ONLY) {
      console.log(`[PREDATOR] ANALYSE_ONLY (score ${predatorResult.score}) — informationnel uniquement, execution NON bloquee (ORACLE V3 quantique)`);
      finalDecision.predator_state = predatorResult.state;
    }
    finalDecision.predator = {
      state: predatorResult.state,
      score: predatorResult.score,
      direction_bias: predatorResult.directionBias,
      triggers: predatorResult.triggers.map(t => ({ name: t.name, confidence: t.confidence, points: t.points, direction: t.direction })),
      disqualifiers: predatorResult.disqualifiers.map(d => d.name)
    };

    // Save analysis (with LLM cost tracking)
    // shouldExecute=true uniquement si validation OK + direction LONG/SHORT + non bloque par Predator
    // (mutable car le check budget risque journalier peut le passer a false plus bas)
    let shouldExecute = validation.valid && finalDecision.direction !== 'SKIP' && !finalDecision.execution_blocked;
    saveAnalysis(marketData, finalDecision, shouldExecute, { model, usage });

    // Persist Predator decision for audit
    try {
      savePredatorDecision(predatorResult, { sonnetCalled: true });
    } catch (e) { console.log(`[PREDATOR] DB save failed: ${e.message}`); }

    // V6: Save prediction (even on SKIP)
    try {
      if (decision.prediction) {
        savePrediction(decision.prediction, null, marketData.price?.price, decision.market_regime);
        console.log(`[PREDICT] Saved: ${decision.prediction.direction} target $${decision.prediction.target_price} in ${decision.prediction.time_window_hours}h (conf ${decision.prediction.confidence}%)`);
        // Send prediction to Telegram
        await sendPrediction(decision.prediction, marketData.price?.price, decision.market_regime).catch(e => console.log(`[PREDICT] Telegram failed: ${e.message}`));
      }
    } catch (err) { console.log(`[PREDICT] Save failed: ${err.message}`); }

    // V6 Item 10: Save shadow variant decisions (3 variants per run)
    try {
      const shadows = evaluateShadowVariants(decision, marketData);
      saveShadowDecisions(null, shadows);
      console.log(`[SHADOW] Saved ${shadows.length} shadow decisions: ${shadows.map(s => s.variant + '=' + s.action).join(', ')}`);
    } catch (err) { console.log(`[SHADOW] Save failed: ${err.message}`); }

    // Send Telegram notification
    const totalPnl = getTotalPnl();
    try {
      const sendOk = await sendSignal(finalDecision, balanceUsd, totalPnl);
      if (sendOk) {
        console.log(`[TELEGRAM] Signal delivered (message_id: ${sendOk.message_id})`);
      } else {
        console.log('[TELEGRAM] Signal NOT sent (bot/chatId missing or disabled)');
      }
    } catch (err) {
      console.log(`[TELEGRAM] Failed to send: ${err.message}`);
    }

    // ── V7: Edge Decay — reduce size if win rate is decaying ──
    if (shouldExecute) {
      const edgeDecay = getEdgeDecay(20);
      if (edgeDecay.sufficient_data && edgeDecay.decay_detected) {
        const originalSize = finalDecision.position_size_usd;
        finalDecision.position_size_usd = Math.max(67, originalSize * edgeDecay.size_multiplier);
        console.log(`[EDGE-DECAY] Win rate ${(edgeDecay.rolling_winrate * 100).toFixed(0)}%, expectancy $${edgeDecay.rolling_expectancy.toFixed(4)} — size x${edgeDecay.size_multiplier}`);
        try { await sendAlert(`⚠️ EDGE DECAY — Win rate en baisse\nRolling: ${(edgeDecay.rolling_winrate * 100).toFixed(0)}% (${edgeDecay.trades_analyzed} trades)\nExpectancy: $${edgeDecay.rolling_expectancy.toFixed(4)}\nTaille reduite a x${edgeDecay.size_multiplier}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
      } else if (edgeDecay.sufficient_data) {
        console.log(`[EDGE-DECAY] OK — Win rate ${(edgeDecay.rolling_winrate * 100).toFixed(0)}%, expectancy $${edgeDecay.rolling_expectancy.toFixed(4)}`);
      }
    }

    // ── Phase 3: Execute trade if valid ──────────────────────────
    if (shouldExecute) {
      // V7: Daily risk budget check — max $2.50 cumulative risk per day
      const DAILY_RISK_BUDGET_USD = 5.00;
      const newTradeRisk = finalDecision.position_size_usd
        * (Math.abs(finalDecision.entry_price - finalDecision.stop_loss) / finalDecision.entry_price)
        * (finalDecision.leverage || 1);
      const todayClosedRisk = Math.abs(Math.min(0, getTodayPnl())); // only losses count as used risk
      const totalRiskToday = todayClosedRisk + newTradeRisk;

      if (totalRiskToday > DAILY_RISK_BUDGET_USD) {
        console.log(`[RISK-BUDGET] Budget risque journalier depasse: $${totalRiskToday.toFixed(2)} > $${DAILY_RISK_BUDGET_USD} (pertes: $${todayClosedRisk.toFixed(2)}, nouveau: $${newTradeRisk.toFixed(2)})`);
        runResult = { type: runType, result: 'RISK_BUDGET', detail: `Budget risque: $${totalRiskToday.toFixed(2)}/$${DAILY_RISK_BUDGET_USD}` };
        try { await sendAlert(`⚠️ BUDGET RISQUE — Trade bloque\nRisque du trade: $${newTradeRisk.toFixed(2)}\nPertes du jour: $${todayClosedRisk.toFixed(2)}\nTotal: $${totalRiskToday.toFixed(2)} > budget $${DAILY_RISK_BUDGET_USD}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
        // Architecture quantique : la prediction directionnelle reste intacte,
        // seul le trade Hyperliquid est bloque par contrainte mecanique.
        shouldExecute = false;
        finalDecision.execution_blocked = true;
        finalDecision.execution_blocked_reason = `Budget risque journalier depasse ($${totalRiskToday.toFixed(2)}/$${DAILY_RISK_BUDGET_USD})`;
      } else {
        console.log(`[RISK-BUDGET] OK — risque: $${newTradeRisk.toFixed(2)}, budget: $${(DAILY_RISK_BUDGET_USD - todayClosedRisk).toFixed(2)} restant`);
      }
    }

    // ✅ OBSERVER MODE guard — 2026-04-11
    // Quand OBSERVER_MODE=1, le bot genere un signal mais n'ecrit JAMAIS sur l'exchange
    // et ne saveTrade pas. Didier execute manuellement via Rabby.
    if (shouldExecute && process.env.OBSERVER_MODE === '1') {
      console.log(`\n[OBSERVER] Signal genere (pas d'execution): ${finalDecision.direction} @ $${finalDecision.entry_price} | SL $${finalDecision.stop_loss} | TP $${finalDecision.take_profit_1} | conf ${finalDecision.confidence}%`);
      console.log('[OBSERVER] Didier execute manuellement via Rabby. Aucun saveTrade, aucun ordre exchange.');
      runResult = {
        type: runType, result: 'SIGNAL_ONLY',
        detail: `${finalDecision.direction} x${finalDecision.leverage} @ $${finalDecision.entry_price} | SL $${finalDecision.stop_loss} | TP $${finalDecision.take_profit_1}`,
        confidence: finalDecision.confidence,
        price: marketData.price?.price
      };
      clearSkipState();
      // Sauvegarder dans paper_trades pour que le prochain run puisse analyser le résultat
      try {
        openPaperTrade('oracle-agent', finalDecision.direction, finalDecision.entry_price, finalDecision.position_size_usd || 60, finalDecision.leverage || 3, finalDecision.stop_loss, finalDecision.take_profit_1);
        console.log(`[PAPER] Trade sauvegardé: ${finalDecision.direction} @ $${finalDecision.entry_price} | SL $${finalDecision.stop_loss} | TP $${finalDecision.take_profit_1}`);
      } catch (err) { console.log(`[PAPER] Save failed: ${err.message}`); }
      // Telegram signal already sent via sendSignal() earlier in this function
    } else if (shouldExecute) {
      console.log(`\n[EXEC] Executing ${finalDecision.direction} — $${finalDecision.position_size_usd?.toFixed(2)} @ ${finalDecision.leverage}x`);
      runResult = {
        type: runType, result: finalDecision.direction,
        detail: `${finalDecision.direction} x${finalDecision.leverage} @ $${finalDecision.entry_price}`,
        confidence: finalDecision.confidence,
        price: marketData.price?.price
      };
      clearSkipState(); // Trade opening — no retry needed

      try {
        const result = await openPosition(
          finalDecision.direction,
          finalDecision.position_size_usd,
          finalDecision.leverage
        );
        console.log(`[EXEC] Position opened`);

        // Get real fill price from exchange (not the LLM recommended price)
        const isLong = finalDecision.direction === 'LONG';
        let realEntryPrice = finalDecision.entry_price; // fallback
        try {
          await new Promise(r => setTimeout(r, 1000)); // wait for fill to register
          const pos = await require('./execution/hyperliquid').getOpenPosition();
          if (pos && pos.entry_price) {
            realEntryPrice = parseFloat(pos.entry_price);
            console.log(`[EXEC] Real fill price: $${realEntryPrice} (LLM recommended: $${finalDecision.entry_price})`);
          }
        } catch (err) {
          console.log(`[EXEC] Could not get real fill price: ${err.message}`);
        }

        // Shift SL/TP by the same delta as the entry price drift (keep LLM distances intact)
        if (realEntryPrice !== finalDecision.entry_price) {
          const priceDelta = realEntryPrice - finalDecision.entry_price;
          const oldSL = finalDecision.stop_loss;
          const oldTP = finalDecision.take_profit_1;

          finalDecision.stop_loss = Math.round(oldSL + priceDelta);
          if (finalDecision.take_profit_1) finalDecision.take_profit_1 = Math.round(oldTP + priceDelta);
          finalDecision.entry_price = realEntryPrice;

          console.log(`[EXEC] SL/TP shifted by delta $${priceDelta.toFixed(0)} (real entry $${realEntryPrice}): SL $${oldSL} → $${finalDecision.stop_loss}, TP $${oldTP} → $${finalDecision.take_profit_1}`);
        }

        // Set stop-loss — CRITICAL: if this fails, close position immediately
        try {
          await setStopLoss(finalDecision.direction, finalDecision.stop_loss);
          console.log(`[EXEC] Stop-loss set at $${finalDecision.stop_loss}`);

          // Verify SL actually exists on exchange
          const slVerified = await verifyTriggerOrder('sl').catch(() => false);
          if (!slVerified) {
            console.error(`[EXEC] CRITICAL — SL placed but NOT found on exchange`);
            throw new Error('SL order not found on exchange after placement');
          }
          console.log(`[EXEC] Stop-loss verified on exchange`);
        } catch (slErr) {
          console.error(`[EXEC] CRITICAL — Stop-loss failed: ${slErr.message}`);
          console.error(`[EXEC] Closing position immediately (no SL = no trade)`);
          try {
            await closePosition();
            console.log(`[EXEC] Position closed (SL failsafe)`);
          } catch (closeErr) {
            console.error(`[EXEC] EMERGENCY — Failed to close position: ${closeErr.message}`);
          }
          try { await sendError(`CRITIQUE: Stop-loss echoue apres ouverture position. Position fermee immediatement.\nErreur SL: ${slErr.message}`); } catch (nErr) { console.log(`[TELEGRAM] Error notif failed: ${nErr.message}`); }
          runResult = { type: runType, result: 'SL_FAILED', detail: slErr.message };
          return;
        }

        // Set take-profit if defined (with retry)
        if (finalDecision.take_profit_1) {
          let tpPlaced = false;
          for (let tpAttempt = 1; tpAttempt <= 3 && !tpPlaced; tpAttempt++) {
            try {
              await setTakeProfit(finalDecision.direction, finalDecision.take_profit_1);
              console.log(`[EXEC] Take-profit set at $${finalDecision.take_profit_1} (attempt ${tpAttempt})`);

              // Wait 2s for exchange to register the order
              await new Promise(r => setTimeout(r, 2000));

              // Verify TP actually exists on exchange
              const tpVerified = await verifyTriggerOrder('tp').catch(() => false);
              if (!tpVerified) {
                console.error(`[EXEC] WARNING — TP attempt ${tpAttempt}/3 not found on exchange`);
                if (tpAttempt === 3) {
                  try { await sendAlert(`ATTENTION: Take-profit place 3x mais non trouve sur l'exchange ($${finalDecision.take_profit_1}). Le filet de securite logiciel prendra le relai.`); } catch (nErr) { console.log(`[TELEGRAM] Alert failed: ${nErr.message}`); }
                }
              } else {
                console.log(`[EXEC] Take-profit verified on exchange`);
                tpPlaced = true;
              }
            } catch (tpErr) {
              console.log(`[EXEC] Take-profit attempt ${tpAttempt}/3 failed: ${tpErr.message}`);
              if (tpAttempt === 3) {
                try { await sendAlert(`Warning: Take-profit non place apres 3 tentatives ($${finalDecision.take_profit_1}). Le filet de securite logiciel prendra le relai.`); } catch (nErr) { console.log(`[TELEGRAM] Alert failed: ${nErr.message}`); }
              }
            }
          }
        }

        // Save to DB
        const tradeInsert = saveTrade({
          direction: finalDecision.direction,
          leverage: finalDecision.leverage,
          entry_price: realEntryPrice,
          stop_loss: finalDecision.stop_loss,
          take_profit_1: finalDecision.take_profit_1,
          take_profit_2: null,
          position_size_usd: finalDecision.position_size_usd,
          confidence: finalDecision.confidence,
          reasoning: finalDecision.reasoning
        });
        // V6: Record which sources were prioritized for later reliability scoring
        try {
          if (tradeInsert?.lastInsertRowid && Array.isArray(finalDecision.sources_prioritisees)) {
            recordSourceAttribution(tradeInsert.lastInsertRowid, finalDecision.sources_prioritisees);
          }
        } catch (err) { console.log(`[SOURCE-ATTR] Failed: ${err.message}`); }

        // Restart trailing manager to monitor new position
        try { restartTrailingLoop(); } catch (err) { console.log(`[TRAILING] Restart failed: ${err.message}`); }

        try { await sendAlert(`Trade execute: ${finalDecision.direction} x${finalDecision.leverage} — $${finalDecision.position_size_usd?.toFixed(2)}\nSL: $${finalDecision.stop_loss} | TP: $${finalDecision.take_profit_1}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
      } catch (err) {
        console.error(`[EXEC] Trade failed: ${err.message}`);
        runResult = { type: runType, result: 'EXEC_FAILED', detail: err.message };

        // SAFETY NET: If position was opened on exchange but code crashed before DB save/SL placement,
        // place an emergency SL and save a recovery trade in DB
        try {
          const hlPos = await require('./execution/hyperliquid').getOpenPosition().catch(() => null);
          const dbOpen = getOpenTrade();
          if (hlPos && !dbOpen) {
            console.error(`[EXEC] ORPHAN DETECTED — position on HL but no trade in DB.`);
            // ✅ OBSERVER MODE guard — aucun SL/TP d'urgence, aucun recovery trade
            if (process.env.OBSERVER_MODE === '1') {
              console.error(`[OBSERVER] Position orpheline detectee apres crash — aucune action. Gere manuellement via Rabby.`);
              try { await sendError(`[OBSERVER] Position orpheline apres crash exec\n${hlPos.direction} ${hlPos.size_btc} BTC @ $${hlPos.entry_price}\nAucune action (mode observateur). Gere manuellement.\nErreur originale: ${err.message}`); } catch (nErr) {}
            } else {
              console.error(`[EXEC] Placing emergency SL.`);
              const emergencyIsLong = hlPos.direction === 'LONG';
              const emergencySL = emergencyIsLong
                ? Math.round(hlPos.entry_price * 0.985)
                : Math.round(hlPos.entry_price * 1.015);
              const emergencyTP = emergencyIsLong
                ? Math.round(hlPos.entry_price * 1.015)
                : Math.round(hlPos.entry_price * 0.985);
              try { await setStopLoss(hlPos.direction, emergencySL); console.log(`[EXEC] Emergency SL placed at $${emergencySL}`); } catch (e) { console.error(`[EXEC] Emergency SL FAILED: ${e.message}`); }
              try { await setTakeProfit(hlPos.direction, emergencyTP); console.log(`[EXEC] Emergency TP placed at $${emergencyTP}`); } catch (e) { console.error(`[EXEC] Emergency TP FAILED: ${e.message}`); }
              saveTrade({
                direction: hlPos.direction,
                leverage: hlPos.leverage,
                entry_price: hlPos.entry_price,
                stop_loss: emergencySL,
                take_profit_1: emergencyTP,
                take_profit_2: null,
                position_size_usd: hlPos.size_btc * hlPos.entry_price,
                confidence: 0,
                reasoning: `[RECOVERY] Trade recupere apres crash: ${err.message}`
              });
              console.log(`[EXEC] Recovery trade saved in DB`);
              try { restartTrailingLoop(); } catch (e) {}
              try { await sendError(`ALERTE: Trade orphelin recupere!\nPosition: ${hlPos.direction} ${hlPos.size_btc} BTC @ $${hlPos.entry_price}\nSL urgence: $${emergencySL}\nTP urgence: $${emergencyTP}\nErreur originale: ${err.message}`); } catch (nErr) {}
            }
          }
        } catch (recoveryErr) {
          console.error(`[EXEC] Recovery FAILED: ${recoveryErr.message}`);
        }

        try { await sendError(`Trade execution failed: ${err.message}`); } catch (nErr) { console.log(`[TELEGRAM] Error notif failed: ${nErr.message}`); }
      }
    } else if (finalDecision.execution_blocked) {
      // Architecture quantique : Sonnet a produit une analyse directionnelle complete,
      // mais l'execution Hyperliquid est bloquee par une contrainte mecanique
      // (Predator ANALYSE_ONLY, budget risque journalier, etc.). La prediction
      // est sauvegardee pour la plateforme Premium et pour la calibration.
      console.log(`\n[AGENT] ANALYSE_ONLY: ${finalDecision.direction} (conf ${finalDecision.confidence}%) — execution bloquee: ${finalDecision.execution_blocked_reason}`);
      runResult = {
        type: runType, result: 'ANALYSE_ONLY',
        detail: `${finalDecision.direction} (${finalDecision.confidence}%) | ${finalDecision.execution_blocked_reason}`,
        confidence: finalDecision.confidence,
        price: marketData.price?.price
      };
    } else if (finalDecision.direction === 'SKIP') {
      console.log('\n[AGENT] Decision: SKIP — no trade executed');
      runResult = {
        type: runType, result: 'SKIP',
        detail: finalDecision.skip_reason || finalDecision.reasoning?.slice(0, 140) || 'Aucune raison',
        confidence: finalDecision.confidence,
        price: marketData.price?.price
      };
      // Save skip state for potential retry in 4h
      if (!isRetry) {
        const priceData = marketData.price || {};
        saveSkipState({
          price: priceData.price || 0,
          atr_current: priceData.atr?.current || 0,
          atr_7d_avg: priceData.atr?.avg7d || 0,
          confidence: finalDecision.confidence || 0,
          volume_delta_divergence: !!(marketData.onchain?.delta_divergence),
          reasoning: finalDecision.skip_reason || finalDecision.reasoning || ''
        });
      }
    } else {
      console.log(`\n[AGENT] Trade rejected by risk manager: ${validation.errors.join(', ')}`);
      runResult = { type: runType, result: 'REJECTED', detail: validation.errors.join(', ') };
      try { await sendAlert(`Trade rejete: ${validation.errors.join(', ')}`); } catch (err) { console.log(`[TELEGRAM] Alert failed: ${err.message}`); }
    }

  } catch (err) {
    console.error(`[AGENT] Fatal error: ${err.message}`);
    console.error(err.stack);
    runResult = { type: runType, result: 'ERROR', detail: err.message };
    try { await sendError(`Fatal: ${err.message}`); } catch (notifErr) { console.log(`[TELEGRAM] Error notif failed: ${notifErr.message}`); }
  } finally {
    releaseLock();
    const elapsed = Date.now() - startTime;
    try { recordRun({ ...runResult, durationMs: elapsed }); } catch (e) { console.log(`[RUNLOG] Failed to record: ${e.message}`); }
    console.log(`\n[AGENT] Run completed in ${(elapsed / 1000).toFixed(1)}s — Result: ${runResult.result}`);
  }
}

// Run if called directly
if (require.main === module) {
  runAgent().then(() => process.exit(0)).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { runAgent };
